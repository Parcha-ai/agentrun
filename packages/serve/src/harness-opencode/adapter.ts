// OpenCode as an AgentRun harness adapter. Written for AgentRun.
//
// A session is the OpenCode harness (harness.ts) driven over the session's own records (the kernel's openDrive on the
// writer the runner lends, `io.writer`): the pinned `opencode serve`, one per drive, with every OpenCode tool off, its
// model behind the session's loopback proxy (@parcha/agentrun-kernel/host) and the host's tools, exactly those `spec.tools`
// names, as its only tools, served over the adapter's own MCP server. Every paid request passes the runner's
// `beforeRequest` first, and its usage comes back through `afterRequest`.
//
// The host's skills (`skills`) are listed in the session's instructions by name and description, and the model reads a
// skill's files with `read_skill_file`: OpenCode's own skills are off.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { READ_SKILL_FILE, hostedTool, readSkillFileTool, skillProblems, toolSchemaProblems, type HostSkill } from "@parcha/agentrun-kernel";
import type { AdapterEvent, AgentAdapter, GateCall, HostTool, PlanLimit, SessionSpec, TurnStatus } from "@parcha/agentrun-kernel";
import { abortedOutcome, createSessionController, openDrive, pendingSubmissions, SessionHalt, type Drive } from "@parcha/agentrun-kernel/kernel";
import { bridgeTool, recoveryNote, settleTurn, transcriptOf, windowBudget } from "@parcha/agentrun-kernel/process";
import { hostHeaderProblems, serialWriter, startModelProxy, type ModelProxyOptions } from "@parcha/agentrun-kernel/host";
import { answerStoppedCalls, INTERRUPT_MS, openCodeHarness, sentSubmissions, type DriveControl } from "./harness.js";
import { openCodePolicy, TOOL_PREFIX } from "./host/policy.js";
import type { OpenCodeEgress } from "./host/egress.js";
import { GO_SESSION_HEADER, goFetch, goRefusedWords, goSessionId } from "./host/go.js";
import type { ConfineChild } from "./host/server.js";
import type { FoundOpenCode } from "./binary.js";
import { verifyOpenCode } from "./verify.js";
import { learnedFront } from "../learn/workflow-draft.js";

/** A name OpenCode keeps whole for an MCP tool (it turns anything else into `_`), short enough that `hands_<name>` is a
 *  function name the Responses API takes (at most 64). */
const TOOL_NAME = new RegExp(`^[A-Za-z0-9_-]{1,${64 - TOOL_PREFIX.length}}$`);

/** `opencode serve` on this machine only, on a port of its choosing (its listening line says which). */
const SERVE_ARGS = ["serve", "--hostname", "127.0.0.1", "--port", "0"]; // key-gate: loopback-rule opencode serve listens on 127.0.0.1 only, on a port of its choosing

export interface OpenCodeProvider {
  /** The provider's origin (`https://api.openai.com`, or a gateway's base): the proxy forwards to its `/v1/responses` only. */
  origin: string;
  /** The provider key, read per request in this process. It never reaches OpenCode's process. */
  credential: () => Promise<string> | string;
  /** Headers sent with every model request, a side call's included (a gateway's spend-logs metadata). OpenCode can
   *  neither set nor override them, and they never reach its process. Send a gateway's only to it. */
  headers?: Readonly<Record<string, string>>;
  /** The upstream is a LiteLLM gateway, as the host's configuration says (ModelProxyOptions.gateway). */
  gateway?: "litellm";
  /** The upstream is OpenCode Go, a person's own subscription, and `origin` its `<base>/openai` (host/go.ts): each request
   *  names the session to it, its usage is booked as the plan's, and the turn ends once the plan does not pay. */
  go?: true;
  /** Told the credential the provider answered 401 to; a credential it answers has that request sent again on it, once
   *  (ModelProxyOptions.credentialRefused). */
  refused?: ModelProxyOptions["credentialRefused"];
  /** The words a turn on Go ends in where Go refuses a request for the plan or the model, or stops paying for its answers
   *  (ModelProxyOptions.planRefused). Absent, or undefined for one: the adapter's own. */
  planRefused?: ModelProxyOptions["planRefused"];
  /** Hold OpenCode's network, and that of all it starts, to the session's own model proxy and tools: it runs in this jail
   *  (agentrun-jail), where this process alone reaches its server, or the turn ends in words that begin
   *  `model_login_egress`. Linux 6.7 or newer, with CONFIG_TCP_MD5SIG. Absent: this process's own network. */
  egress?: OpenCodeEgress;
}

export interface OpenCodeAdapterOptions {
  /** The provider's model id, or one per tier (`default` when a node names none). */
  model: string | { default: string; fast?: string; strong?: string };
  provider: OpenCodeProvider;
  /** The OpenCode to run, as the host found it (an image's own install of it): checked against the pins as any other, and
   *  no other is looked for. Absent: the one this machine has (findOpenCode). */
  binary?: FoundOpenCode;
  /** Start OpenCode under the host's confinement (a `setpriv --no-new-privs` prefix, say). It may only add in front of
   *  the pinned binary and its arguments, and never touches its environment. */
  confine?: ConfineChild;
  /** The price of a response; null (or no function) records its cost as unknown. */
  price?: ModelProxyOptions["price"];
  /** The most output tokens one request may ask for. Default 32 000. */
  maxOutputTokens?: number;
  /** The model's context window, in tokens: OpenCode is told it (its model's `limit.context`), and the host's bound on one
   *  tool result is its share of it (the kernel's resultMaxChars). A session's own (SessionSpec.contextWindow) wins; on
   *  OpenCode Go, the smaller. With neither, OpenCode is told 272 000 and the host's bound alone holds a result. */
  contextWindow?: number;
  /** Where sessions keep their private directories when the host lends none (`io.dir`): one per session key. */
  sessionsDir?: string;
  /** The host's skills, listed to the model by name and description and read with `read_skill_file`, and no others. */
  skills?: readonly HostSkill[];
  /** How long a drive waits for OpenCode's event stream to open, on each of its three tries. Default 10 s. */
  eventConnectMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** For tests: a command that speaks `opencode serve`'s protocol instead of OpenCode (needs AGENTRUN_OPENCODE_STANDIN=1
   *  under a test runner). */
  standIn?: { command: string; args?: string[]; env?: Record<string, string> };
  /** For tests: the fetch the model proxy forwards with. */
  fetch?: typeof fetch;
}

/** The adapter's event for a harness live event, if it has one: exactly the four a host reads. A call's `tool_end`
 *  carries the result text the log recorded; names are the host's own (the bridge is keyed by them). */
function adapterEvent(event: unknown): AdapterEvent | undefined {
  const e = event as { type?: string; delta?: unknown; name?: unknown; callId?: unknown; args?: unknown; isError?: unknown; result?: unknown; truncated?: unknown };
  if (e?.type === "text" && typeof e.delta === "string") return { type: "text", delta: e.delta };
  if (e?.type === "tool_start" && typeof e.name === "string") return { type: "tool_start", callId: String(e.callId ?? ""), name: e.name, args: e.args };
  if (e?.type === "tool_end" && typeof e.name === "string") return { type: "tool_end", callId: String(e.callId ?? ""), name: e.name, isError: e.isError === true, ...(typeof e.result === "string" ? { result: e.result } : {}), ...(e.truncated === true ? { truncated: true as const } : {}) };
  return undefined;
}

const turnsIn = (drive: Drive) => transcriptOf(drive.state()).filter((r) => r.data?.type === "turn");

/** The skills as the instructions list them: each by name and description, read with `read_skill_file`. The
 *  description as YAML reads it (learnedFront, the one front-matter reader: a quoted one's escapes decoded), so a quote
 *  in it reaches the model as a quote, never as `\"`; on one line. A SKILL.md that reader can't read whole is a
 *  revision's own skill the adapter's check accepted (skillProblems reads its name and description lines alone; a
 *  learned one never reaches a run unread, as the learning checker refuses it): its description is that line's
 *  (descriptionLine). */
export function skillsNote(skills: readonly Pick<HostSkill, "name" | "files">[]): string {
  const lines = ["You have these skills. Read a skill's SKILL.md with read_skill_file before you use it, and the files it names the same way."];
  for (const skill of skills) {
    const md = skill.files["SKILL.md"] ?? "";
    const front = learnedFront(md);
    const description = ((front ? front.description : descriptionLine(md)) ?? "").replace(/\s+/g, " ").trim();
    lines.push(`- ${skill.name}: ${description}`);
  }
  return lines.join("\n");
}

/** A SKILL.md's `description:` line as the adapter's check reads it (skillProblems: the front matter's first
 *  `description:` line), its value without one pair of surrounding quotes; undefined with none. */
function descriptionLine(md: string): string | undefined {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(md)?.[1];
  const value = front === undefined ? undefined : /^description:[ \t]*(\S.*?)\s*$/m.exec(front)?.[1];
  if (value === undefined) return undefined;
  const quoted = /^(['"])(.*)\1$/.exec(value);
  return quoted ? quoted[2] : value;
}

export function openCodeAdapter(options: OpenCodeAdapterOptions): AgentAdapter {
  const skills = options.skills ?? [];
  const skillsWrong = skillProblems(skills);
  if (skillsWrong.length) throw new Error(`opencode: ${skillsWrong.join("; ")}`);
  const headersWrong = hostHeaderProblems(options.provider?.headers);
  if (headersWrong.length) throw new Error(`opencode: provider.headers: ${headersWrong.join("; ")}`);
  // The binary is checked once, here, against the pins: a mismatch or a missing binary is the host's to report, before
  // any run starts (OpenCodePinMismatch, OpenCodeNotInstalled). A test's stand-in runs no OpenCode. Where OpenCode's
  // network is held, the check doesn't start it: it starts in its jail alone.
  if (options.standIn) {
    if (process.env.AGENTRUN_OPENCODE_STANDIN !== "1") throw new TypeError("opencode: a stand-in for OpenCode needs AGENTRUN_OPENCODE_STANDIN=1");
    // A test runner's own mark (node --test's NODE_TEST_CONTEXT), never NODE_ENV=test, which a production server can carry.
    if (!process.env.NODE_TEST_CONTEXT) throw new TypeError("opencode: a stand-in for OpenCode runs only under a test runner");
  }
  const checked = options.standIn ? undefined : verifyOpenCode(options.binary, undefined, { start: !options.provider?.egress }).path;
  const modelFor = (spec: SessionSpec): string => {
    if (typeof options.model === "string") return options.model;
    return (spec.tier && spec.tier !== "default" ? options.model[spec.tier] : undefined) ?? options.model.default;
  };

  return {
    id: "opencode",
    check(spec) {
      const problems: string[] = [];
      if (spec.context === "fork") problems.push("OpenCode sessions cannot fork another session's transcript; declare context: \"fresh\"");
      const seen = new Set<string>();
      for (const tool of spec.tools) {
        if (!TOOL_NAME.test(tool.name)) problems.push(`the tool name ${JSON.stringify(tool.name.slice(0, 80))} is not one OpenCode keeps whole (letters, digits, _ and -, at most ${64 - TOOL_PREFIX.length})`);
        if (seen.has(tool.name)) problems.push(`the tool ${tool.name} is given twice`);
        if (skills.length && tool.name === READ_SKILL_FILE) problems.push(`the tool name ${READ_SKILL_FILE} is the adapter's own when it has skills`);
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
      if (problems.length) throw new Error(`opencode: ${problems.join("; ")}`);
      const dir = io.dir ?? (options.sessionsDir ? join(options.sessionsDir, createHash("sha256").update(spec.key).digest("hex").slice(0, 32)) : undefined);
      if (!dir) throw new Error("opencode: a session needs a private directory: the host lends one (io.dir), or pass sessionsDir");

      // With skills the model also reads their files (read_skill_file), from the session's own copy of them.
      const skillsDir = join(dir, "skills");
      const tools: HostTool[] = skills.length ? [...spec.tools, hostedTool(io, readSkillFileTool(skillsDir, skills.map((skill) => ({ name: skill.name, files: Object.keys(skill.files) }))))] : spec.tools;
      if (skills.length) {
        const { mkdirSync, writeFileSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        for (const skill of skills) {
          for (const [path, text] of Object.entries(skill.files)) {
            const file = join(skillsDir, skill.name, path);
            mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
            writeFileSync(file, text, { mode: 0o600 });
          }
        }
      }
      const instructions = [...spec.system, ...(skills.length ? [skillsNote(skills)] : [])].join("\n\n");
      const effort = spec.effort ?? spec.thinking;
      const go = options.provider.go === true;
      const window = go && spec.contextWindow !== undefined && options.contextWindow !== undefined ? Math.min(spec.contextWindow, options.contextWindow) : spec.contextWindow ?? options.contextWindow;
      /** Where the person's plan stands: what the running turn met of its limit, which its end says. */
      let planLimit: PlanLimit | undefined;
      const provider: OpenCodeProvider = go ? {
        ...options.provider,
        headers: { ...options.provider.headers, [GO_SESSION_HEADER]: goSessionId(spec.key) },
        planRefused: (refusal) => {
          if (refusal.why === "plan_limit") planLimit = refusal.limit;
          return options.provider.planRefused?.(refusal) ?? goRefusedWords(refusal);
        },
      } : options.provider;
      const forward = go ? goFetch(provider.origin, options.fetch ?? fetch, options.log) : options.fetch;
      let control: DriveControl | undefined;
      const harness = openCodeHarness({
        ownerSignal: io.signal,
        tools: tools.map((tool) => bridgeTool(tool)),
        model: modelFor(spec),
        ...(instructions ? { instructions } : {}),
        ...(effort ? { effort: String(effort) } : {}),
        dir,
        ...(io.cwd ? { cwd: io.cwd } : {}),
        // A stand-in is given the same server arguments as OpenCode, so it listens where OpenCode would.
        command: options.standIn ? { command: options.standIn.command, args: [...(options.standIn.args ?? []), ...SERVE_ARGS], ...(options.standIn.env ? { env: options.standIn.env } : {}) } : { command: checked!, args: [...SERVE_ARGS] },
        ...(options.confine ? { confine: options.confine } : {}),
        ...(options.provider.egress ? { egress: options.provider.egress } : {}),
        provider,
        hooks: io.models as never,
        ...(options.price ? { price: options.price } : {}),
        ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
        // The window the host knows (the session's, from its catalog; else this adapter's). Only with neither is OpenCode
        // told 272,000, a guess, and then no tool result is held to it: the host's bound alone.
        contextWindow: window ?? 272_000,
        ...windowBudget(window, spec.system),
        ...(options.eventConnectMs ? { eventConnectMs: options.eventConnectMs } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(forward ? { fetch: forward } : {}),
        // The host's gate, asked by the kernel's tool bridge before anything of a call is written.
        ...(io.gate ? { gate: (call: GateCall) => io.gate!(call) } : {}),
        ...(io.crosses ? { crosses: io.crosses } : {}),
        ...(io.hostNotes ? { hostNotes: io.hostNotes } : {}),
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
        name: "opencode",
        initial: holdsTurn(initial) ? "open_turn"
          : initial.submissions.length === 0 && turnsIn(drive).length === 0 ? "new" : "idle",
        holdsTurn: () => holdsTurn(drive.state()),
        // Interrupt gives OpenCode a chance to abort first. Only close
        // unconditionally halts the drive.
        halt(reason) {
          if (reason.kind === "closed") drive.halt?.(reason);
        },
        closeHost,
      });

      // Whether this session's interrupt stopped the turn in flight (its end is not written: the turn stays open).
      let interrupted = false;
      const run = () => {
        const before = turnsIn(drive).length;
        const current = drive;
        interrupted = false;
        planLimit = undefined;
        return session.start(async (finish) => {
          let next: "idle" | "open_turn" = "idle";
          let outcome: { status: TurnStatus; error?: string };
          // The turn's answer cut at the model's output limit, as its end in the records says: told on its turn_end.
          let cut: { stopReason: "length"; outputTokens?: number } | undefined;
          try {
            const driveEnd = await harness.drive(current);
            const ended = turnsIn(current).slice(before).at(-1)?.data as { status?: TurnStatus; error?: string; stopReason?: unknown; outputTokens?: unknown } | undefined;
            if (ended?.stopReason === "length") cut = { stopReason: "length", ...(typeof ended.outputTokens === "number" ? { outputTokens: ended.outputTokens } : {}) };
            // A turn its interrupt stopped has no end in the records (it stays open): interrupted.
            outcome = ended?.status ? { status: ended.status, ...(ended.error ? { error: ended.error } : {}) } : interrupted || driveEnd === "interrupted" ? { status: "interrupted" } : { status: "failed", error: "the turn ended with no outcome in the session's records" };
            if (driveEnd === "interrupted" && holdsTurn(current.state())) next = "open_turn";
          } catch (error) {
            // Stopped by the session or its host: interrupted. Halted by anything else: failed, naming why.
            outcome = current.signal.aborted
              ? abortedOutcome(current.signal, io.signal)
              : { status: "failed", error: String((error as Error)?.message ?? error).slice(0, 500) };
            // A stop that landed before this turn ran (while send() was still recording its prompt) found no turn to stop,
            // and reads the session as it was: the turn is open now, its prompt pending, so it reads open_turn (#1565, as
            // codex's adapter does).
            if (current.signal.aborted) next = holdsTurn(current.state()) ? "open_turn" : "idle";
          }
          finish(next);
          io.onEvent({ type: "turn_end", status: outcome.status, ...(cut && outcome.status === "completed" ? cut : {}), ...(planLimit ? { planLimit } : {}) });
          return outcome;
        });
      };
      // A drive that was halted holds the session no more: the next turn opens a fresh one, on the same writer.
      const ready = async () => {
        if (session.phase === "closed") throw new Error("opencode: the session is closed");
        if (session.running) await session.running;
        if (drive.signal.aborted && !io.signal.aborted) drive = await open();
      };

      // The session's host port (AdapterSession.port): the host's own requests beside OpenCode's (a learned workflow's
      // node) on the session's route, built from the drive proxy's own pieces (the same policy, origin, credential, price
      // and the session's booking, io.models), on a listener the session holds: a drive's proxy closes with its drive, and
      // an approved call runs before any turn. Side keys only; its policy object is its own. Closed with the session.
      // Started once the session's drive is open, the last step that can fail: an open that fails leaves no listener.
      const hostPort = await startModelProxy({
        policy: openCodePolicy({ model: modelFor(spec), tools: [], ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(go ? { go } : {}) }),
        hooks: io.models as never,
        model: modelFor(spec),
        origin: provider.origin,
        credential: async () => (await provider.credential()) ?? "",
        ...(provider.headers ? { headers: provider.headers } : {}),
        ...(provider.gateway ? { gateway: provider.gateway } : {}),
        ...(provider.refused ? { credentialRefused: provider.refused } : {}),
        ...(provider.planRefused ? { planRefused: provider.planRefused } : {}),
        ...(options.price ? { price: options.price } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(forward ? { fetch: forward } : {}),
      }, randomBytes(32).toString("base64url"));
      let hostClosed = false;
      async function closeHost() {
        if (hostClosed) return;
        hostClosed = true;
        await hostPort.close().catch(() => {});
      }
      io.signal.addEventListener("abort", () => void closeHost(), { once: true });
      if (io.signal.aborted) await closeHost();
      return {
        get state() { return session.state; },
        async send(text) {
          await ready();
          await drive.submit({ id: randomUUID(), kind: "prompt", text });
          void run();
        },
        async recover() {
          if (session.state !== "open_turn") throw new Error("opencode: there is no turn to recover");
          await ready();
          void run();
        },
        async settleOpenTurn(options = {}) {
          if (session.state !== "open_turn") throw new Error("opencode: there is no turn to settle");
          await ready();
          // The turn's end in the session's own transcript, as a turn that ends writes it: the next open finds no open turn,
          // and the next turn carries no recovery of this one. Nothing is sent, and OpenCode is not started. A prompt the turn
          // placed and OpenCode was never sent (no send mark: the stop came between the two) is carried into the next
          // message, as an unplaced one is; a follow-up's own is not.
          const folded = drive.state();
          const sent = sentSubmissions(folded);
          const unsent = (recoveryNote(folded)?.turn.placed ?? []).filter((id) => !sent.has(id));
          // Before the turn's end: lost in between, the turn is still open, and the next settle answers what is left.
          if (options.stopped) await answerStoppedCalls(drive);
          await settleTurn(drive, { unsent, ...(options.opening === undefined ? {} : { host: options.opening }) });
          session.settled();
        },
        async stopCalls() {
          if (session.state !== "open_turn") throw new Error("opencode: there is no open turn");
          await ready();
          await answerStoppedCalls(drive);
        },
        turnEnd: session.turnEnd,
        async interrupt() {
          // OpenCode is asked to end the turn (it stops spending), and no end is written for it, as codex's interrupt
          // writes none: the turn stays open, its host settles it (a person's stop), or the next process resumes it (the
          // server's own stop, #1578). If OpenCode does not end it within INTERRUPT_MS, the drive is halted, the same.
          interrupted = true;
          const stopped = control ? await control.interrupt(INTERRUPT_MS).catch(() => false) : false;
          if (!stopped) drive.halt?.(new SessionHalt("interrupted"));
          return session.interrupt();
        },
        async close() {
          // Only the first OpenCode caller waits for the turn and host port.
          if (session.phase === "closed") return;
          return session.close();
        },
        // The session's one model route, for the host's own request beside OpenCode's: the session's host port, which
        // never restarts once closed.
        port: (label: string) => (session.phase === "closed" || hostClosed ? undefined : { url: `${hostPort.url}`, key: hostPort.sideKey(label), model: modelFor(spec), api: "openai-responses" as const }),
      };
    },
  };
}
