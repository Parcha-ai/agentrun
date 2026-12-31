// Any ACP agent as an AgentRun harness adapter, from its recipe. Written for AgentRun.
//
// A session is the ACP harness (harness.ts) driven over the session's own records (the kernel's openDrive on the writer
// the runner lends, `io.writer`): the agent over stdio in a private HOME, the host's tools, exactly those `spec.tools`
// names, as one loopback MCP server, and each permission request for a tool of the agent's own through the host's gate.
// Its model is the agent's: a plan-billed agent's requests never reach the host, so the adapter bounds the run itself
// (the recipe's maxTurns and maxToolCalls); a proxy-billed one's go through the host's proxy (the `proxy` option), which
// asks the session's booking (`io.models`) before each paid request and books it once it answers.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { toolSchemaProblems } from "@parcha/agentrun-kernel";
import type { AdapterEvent, AgentAdapter, CapCut, CutSpan, GateCall, ModelPort, TurnStatus } from "@parcha/agentrun-kernel";
import { abortedOutcome, createSessionController, openDrive, pendingSubmissions, SessionHalt, type Drive } from "@parcha/agentrun-kernel/kernel";
import { bridgeTool, eachResultBudget, keptCapCuts, recoveryNote, settleTurn, settleUnread, transcriptOf, type TurnBudget, windowBudget } from "@parcha/agentrun-kernel/process";
import { serialWriter, type ParentWatch } from "@parcha/agentrun-kernel/host";
import { acpHarness, answerStoppedCalls, sentSubmissions, type DriveControl } from "./harness.js";
import { recipeProblems, type AcpRecipe } from "./recipe.js";
import { cutKeys, keysToCut } from "./host/key-cut.js";
import type { ConfineChild } from "./host/child.js";
import type { StepTold, StepTries } from "./host/failing-step.js";
import { resolveHelpers } from "./host/own-helpers.js";

/** A tool name every ACP agent we know keeps whole in its MCP client. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** How long a stop waits for the agent to end the turn itself (session/cancel) before the drive is halted. */
const INTERRUPT_MS = 3_000;

export interface AcpAdapterOptions {
  /** The agent: how to start it, what it declares, where it keeps its sessions, who bills its model. */
  recipe: AcpRecipe;
  /** Where sessions keep their private directories when the host lends none (`io.dir`): one per session key. */
  sessionsDir?: string;
  /** Start the agent under the host's confinement (a `setpriv --no-new-privs` prefix, say). */
  confine?: ConfineChild;
  parentWatch?: ParentWatch;
  /** The environment the child's allowlist (PATH, LANG, TZ) reads. Default process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Proxy billing: what each agent process gets to reach the host's model proxy (its variables), closed with it, started
   *  on the session's booking. Required for a recipe billed `proxy` (Goose's is `gooseProxy`). */
  proxy?: AcpProxy;
  /** Run before every start of the agent's process, a restart included (Goose's: its pin, verifyPinnedBinaryAsync). A
   *  throw refuses that start. */
  beforeStart?: (command: string, start: { readonly home: string; readonly work: string; readonly signal: AbortSignal }) => Promise<void>;
  /** How long an MCP call waits for the agent's tool_call that announces it. Default 10 s. */
  callIdWaitMs?: number;
  /** How long each step of the agent's start may take, its session's opening among them. Default 60 s. One that takes
   *  longer starts the agent once more, when its model is billed by proxy and no request was asked for. */
  startMs?: number;
  /** The model's context window, in tokens: the host's bound on one tool result is its share of it (the kernel's
   *  resultMaxChars), under HOST_RESULT_MAX_CHARS. A session's own (SessionSpec.contextWindow) wins. Absent, and none on
   *  the session: the host's bound alone. */
  contextWindow?: number;
  /** Whether a turn's results together are held to what the window has left (the kernel's TurnBudget). Default true;
   *  false for an agent that sums its conversation up by itself: each result has its own bound alone. */
  turnShare?: boolean;
  /** The most UTF-8 bytes of one tool result the agent hands its model (ResultBudget.maxBytes). Absent: no such bound. */
  resultMaxBytes?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Log each call the agent announces, ids and names only (AcpHarnessOptions.debug). */
  debug?: boolean;
}

/** What a proxy-billed agent process's proxy is started for: its session's booking and tools, and its drive's stop. */
export interface AcpProxySession {
  /** The session's booking (`SessionIO.models`): every paid request is asked about before it leaves and booked once it
   *  answers, the runner's cap and books for every harness. */
  readonly models: ModelPort;
  /** The host's tools, by the names the session has them under. */
  readonly tools: readonly string[];
  /** The names and descriptions this start actually lists over MCP, in order. */
  readonly listing?: readonly { name: string; description: string }[];
  /** Our MCP server's name at this start (mcpServerName): the agent names each tool `<server>__<tool>`. */
  readonly server?: string;
  /** Ends the agent's drive: its turn ends failed in `reason`'s words. */
  halt(reason: unknown): void;
  /** Told of each step the agent asks of its model (failingStep). */
  readonly step?: StepTold;
  /** The session's turn budget (ResultBudget.turn): a proxy opens it with each answer's facts (ModelProxyOptions.turn). */
  readonly turn?: TurnBudget;
  /** The context window that budget is kept in, in tokens, for an agent that must be told of it. */
  readonly contextWindow?: number;
  /** The messages the agent was given so far, oldest first, whole, as the session's records hold them: the first, and each
   *  later one the person wrote (saidSoFar). */
  readonly said?: () => readonly string[];
  /** The host's finder of spans no cut may stand inside (SessionIO.crosses). */
  readonly crosses?: CutSpan;
  /** The session's run, for the proxy's log. */
  readonly runId?: string;
}

/** A proxy for one agent process: the variables that point it at the proxy, and the proxy's close. `files`: written into
 *  the agent's HOME once the proxy is up, for an agent that reads the proxy's address from a file (Muse's settings.json).
 *  `failed`: why the last request of the turn got no whole answer, in our words. `begin`: a turn begins, with the count
 *  kept of one that goes on (FailingStep.begin). `nothing`: why a turn its agent calls complete is not, its last answer
 *  having given nothing (FailingStep.nothing). `admit`, when the proxy checks who calls it (ModelProxyOptions.peers), is told the agent's pid as soon as the process
 *  is spawned. */
export type AcpProxy = (session: AcpProxySession) => Promise<{ env: Record<string, string>; files?: Readonly<Record<string, string>>; close(): Promise<void>; failed?(): string | undefined; begin?(kept?: StepTries): void; nothing?(): string | undefined; admit?(pid: number): void }>;

/** The adapter's event for a harness live event, if it has one. */
function adapterEvent(event: unknown): AdapterEvent | undefined {
  const e = event as { type?: string; delta?: unknown; text?: unknown; name?: unknown; callId?: unknown; args?: unknown; isError?: unknown; result?: unknown; truncated?: unknown; parent?: unknown };
  if (e?.type === "text" && typeof e.delta === "string") return { type: "text", delta: e.delta };
  if (e?.type === "tool_start" && typeof e.name === "string") return { type: "tool_start", callId: String(e.callId ?? ""), name: e.name, args: e.args, ...(typeof e.parent === "string" ? { parent: e.parent } : {}) };
  if (e?.type === "tool_end" && typeof e.name === "string") return { type: "tool_end", callId: String(e.callId ?? ""), name: e.name, isError: e.isError === true, ...(typeof e.result === "string" ? { result: e.result } : {}), ...(e.truncated === true ? { truncated: true as const } : {}) };
  if (e?.type === "notice" && typeof e.text === "string") return { type: "notice", text: e.text };
  return undefined;
}

const turnsIn = (drive: Drive) => transcriptOf(drive.state()).filter((r) => r.data?.type === "turn");

/** The ACP agent `options.recipe` names, as a harness adapter under the recipe's id. */
export function acpAdapter(options: AcpAdapterOptions): AgentAdapter {
  const recipe = options.recipe;
  const problems = recipeProblems(recipe);
  if (problems.length) throw new Error(`acp: the recipe ${JSON.stringify(recipe?.id ?? "")} cannot run: ${problems.join("; ")}`);
  if (recipe.billing.kind === "proxy" && !options.proxy) throw new Error(`acp: the recipe ${recipe.id} is billed through the host's proxy, and the adapter was given no proxy option`);
  const label = recipe.label ?? recipe.id;
  // The programs its helpers run, by their real paths on this host, read now: a link or a file changed later is not one.
  const helpers = resolveHelpers(recipe.helpers ?? [], options.log);

  return {
    id: recipe.id,
    check(spec) {
      const problems: string[] = [];
      if (spec.context === "fork") problems.push(`${label} sessions cannot fork another session's transcript; declare context: "fresh"`);
      const seen = new Set<string>();
      for (const tool of spec.tools) {
        if (!TOOL_NAME.test(tool.name)) problems.push(`the tool name ${JSON.stringify(tool.name.slice(0, 80))} is not one an MCP client keeps whole (letters, digits, _ and -, at most 64)`);
        if (seen.has(tool.name)) problems.push(`the tool ${tool.name} is given twice`);
        seen.add(tool.name);
        try {
          problems.push(...toolSchemaProblems(tool.name, tool.inputSchema));
        } catch (error) {
          problems.push(`${tool.name}: /: the tool's schema could not be checked (${String((error as Error)?.message ?? error).slice(0, 120)})`);
        }
      }
      return problems;
    },
    async open(spec, io) {
      const problems = this.check(spec);
      if (problems.length) throw new Error(`acp: ${problems.join("; ")}`);
      const dir = io.dir ?? (options.sessionsDir ? join(options.sessionsDir, createHash("sha256").update(spec.key).digest("hex").slice(0, 32)) : undefined);
      if (!dir) throw new Error("acp: a session needs a private directory: the host lends one (io.dir), or pass sessionsDir");
      const instructions = spec.system.join("\n\n");
      let control: DriveControl | undefined;
      /** The host closes and the agent failed with it: the turn in flight is left open for the session's next opening. */
      let leftOpen = false;
      // Each tool result held to the model's share of its window (the session's, else this adapter's; none: the host's
      // bound), and, with `turnShare`, a turn's results to what it has left, which a proxy reads from each answer.
      const window = spec.contextWindow ?? options.contextWindow;
      const budget = options.turnShare === false ? eachResultBudget(window) : windowBudget(window, spec.system);
      const turn = budget.resultBudget?.turn;
      // The cap's cut of the turn's last answer request: the agent says only that its answer stopped at max_tokens, so a
      // turn whose answer the run's cap limited says the cap's figures on its turn_end, as the CLI adapters' do.
      const capCuts = keptCapCuts(io.models);
      const harness = acpHarness({
        recipe,
        tools: spec.tools.map((tool) => bridgeTool(tool)),
        ...budget,
        ...(options.resultMaxBytes ? { resultBudget: { ...budget.resultBudget, maxBytes: options.resultMaxBytes } } : {}),
        ...(instructions ? { instructions } : {}),
        ...(spec.withdrawable ? { withdrawable: spec.withdrawable } : {}),
        dir,
        ...(io.cwd ? { cwd: io.cwd } : {}),
        ...(options.confine ? { confine: options.confine } : {}),
        ...(options.parentWatch ? { parentWatch: options.parentWatch } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.proxy ? { proxy: (drive) => options.proxy!({ listing: drive.listing, models: capCuts.hooks, tools: spec.tools.map((tool) => tool.name), server: drive.server, halt: drive.halt, step: drive.step, said: drive.said, ...(io.crosses ? { crosses: io.crosses } : {}), ...(turn ? { turn } : {}), ...(budget.resultBudget?.contextWindow ? { contextWindow: budget.resultBudget.contextWindow } : {}), ...(drive.runId !== undefined ? { runId: drive.runId } : {}) }) } : {}),
        ...(options.beforeStart ? { beforeStart: options.beforeStart } : {}),
        ...(options.callIdWaitMs !== undefined ? { callIdWaitMs: options.callIdWaitMs } : {}),
        ...(options.startMs !== undefined ? { startMs: options.startMs } : {}),
        ...(recipe.billing.kind === "proxy" ? { asked: capCuts.asked } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(options.debug ? { debug: true } : {}),
        helpers,
        // The host's gate: asked by the kernel's tool bridge for our tools, and by the harness for the agent's own.
        ...(io.gate ? { gate: (call: GateCall) => io.gate!(call) } : {}),
        ...(io.crosses ? { crosses: io.crosses } : {}),
        ...(io.hostNotes ? { hostNotes: io.hostNotes } : {}),
        ...(io.hostCloses ? { hostCloses: async () => (leftOpen = await io.hostCloses!()) } : {}),
      }, (c) => void (control = c));

      const live = (event: unknown) => {
        const mapped = adapterEvent(event);
        if (mapped) io.onEvent(mapped);
      };
      // Every drive of this session writes through one serialized writer, so a drive opened after an interrupt reads only
      // once the halted drive's last writes are in.
      const writer = serialWriter(io.writer);
      const open = () => openDrive({ writer, signal: io.signal, live, ...(io.cutWords ? { cutWords: io.cutWords } : {}) });
      let drive = await open();
      const initial = drive.state();
      // A turn is open while the session holds input no turn placed, or a turn with no end (its recovery note).
      const holdsTurn = (folded: typeof initial) => Boolean(recoveryNote(folded)) || pendingSubmissions(folded).length > 0;
      const session = createSessionController({
        name: "acp",
        initial: holdsTurn(initial) ? "open_turn" : initial.submissions.length === 0 && turnsIn(drive).length === 0 ? "new" : "idle",
        holdsTurn: () => holdsTurn(drive.state()),
        // ACP decides whether to halt on interrupt after giving the agent a chance to cancel.
        halt(reason) {
          if (reason.kind === "closed") drive.halt?.(reason);
        },
        closeHost: () => harness.close(),
      });

      let interrupted = false;
      const run = () => {
        const before = turnsIn(drive).length;
        const current = drive;
        interrupted = false;
        leftOpen = false;
        return session.start(async (finish) => {
          let next: "idle" | "open_turn" = "idle";
          let outcome: { status: TurnStatus; error?: string };
          let cut: { stopReason: "length"; capCut?: CapCut } | undefined;
          capCuts.reset();
          try {
            await harness.drive(current);
            const ended = turnsIn(current).slice(before).at(-1)?.data as { status?: TurnStatus; error?: string; stopReason?: unknown } | undefined;
            if (ended?.stopReason === "length") {
              const capCut = capCuts.capCut();
              cut = { stopReason: "length", ...(capCut ? { capCut } : {}) };
            }
            outcome = ended?.status ? { status: ended.status, ...(ended.error ? { error: ended.error } : {}) } : interrupted || leftOpen ? { status: "interrupted" } : { status: "failed", error: "the turn ended with no outcome in the session's records" };
            if (leftOpen && holdsTurn(current.state())) next = "open_turn";
          } catch (error) {
            // Stopped by the session or its host: interrupted. Halted by anything else: failed, naming why, the recipe's keys
            // cut before the words are shortened (key-cut.ts).
            const keys = keysToCut((recipe.keys ?? []).map((name) => (options.env ?? process.env)[name]));
            outcome = current.signal.aborted ? abortedOutcome(current.signal, io.signal) : { status: "failed", error: cutKeys(String((error as Error)?.message ?? error), keys).slice(0, 500) };
            if (current.signal.aborted && holdsTurn(current.state())) next = "open_turn";
          }
          finish(next);
          io.onEvent({ type: "turn_end", status: outcome.status, ...(cut && outcome.status === "completed" ? cut : {}) });
          return outcome;
        });
      };
      // A drive that was halted holds the session no more: the next turn opens a fresh one, on the same writer.
      const ready = async () => {
        if (session.phase === "closed") throw new Error("acp: the session is closed");
        if (session.running) await session.running;
        if (drive.signal.aborted && !io.signal.aborted) drive = await open();
      };
      return {
        get state() {
          return session.state;
        },
        async send(text, sent) {
          await ready();
          // A submission of its own every time, as every process adapter's: the host's message id names its row, and a
          // message sent again after a runner was lost is a new turn of the session's, never folded into the one placed.
          await drive.submit({ id: randomUUID(), kind: "prompt", text, ...(sent?.origin ? { origin: sent.origin } : {}) });
          void run();
        },
        async recover() {
          if (session.state !== "open_turn") throw new Error("acp: there is no turn to recover");
          await ready();
          void run();
        },
        async settleOpenTurn(settle = {}) {
          if (session.state !== "open_turn") throw new Error("acp: there is no turn to settle");
          await ready();
          // The turn's end in the session's own transcript: nothing is sent, the agent is not started. A prompt the turn
          // placed and never sent (no send mark) is carried into the next message.
          const folded = drive.state();
          const sent = sentSubmissions(folded);
          const unsent = (recoveryNote(folded)?.turn.placed ?? []).filter((id) => !sent.has(id));
          await settleTurn(drive, { unsent, ...(settle.opening === undefined ? {} : { host: settle.opening }) });
          session.settled();
        },
        async stopCalls() {
          if (session.state !== "open_turn") throw new Error("acp: there is no open turn");
          await ready();
          await answerStoppedCalls(drive);
          // A message the agent was never sent is over with its turn, its words carried into the next; else the turn stays
          // open, also with another message waiting (a new agent session holds none of what it did), and its log says a
          // person stopped it (stoppedOpen: the note the next message goes with).
          const folded = drive.state();
          const sent = sentSubmissions(folded);
          if (await settleUnread(drive, (recoveryNote(folded)?.turn.placed ?? []).filter((id) => !sent.has(id)), { sentStays: true })) session.settled();
        },
        turnEnd: session.turnEnd,
        async interrupt() {
          // The agent is asked to end the turn (session/cancel), and no end is written for it: the turn stays open. If it
          // does not end it within INTERRUPT_MS, the drive is halted, which ends the agent's process.
          interrupted = true;
          const stopped = control ? await control.interrupt(INTERRUPT_MS).catch(() => false) : false;
          if (!stopped) drive.halt?.(new SessionHalt("interrupted"));
          return session.interrupt();
        },
        async close() {
          // Only the first ACP caller waits for the harness to finish closing.
          if (session.phase === "closed") return;
          return session.close();
        },
      };
    },
  };
}
