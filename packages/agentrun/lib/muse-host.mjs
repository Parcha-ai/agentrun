// The laptop half of `agentrun muse`: the stock Muse Code TUI, unmodified, attached to a run on the muse harness. Muse can
// attach a second terminal to a session another process of this user hosts (`muse attach`). This file is that host: it
// lists the run as such a session in the folder Muse looks in, and answers the TUI from the run's one line (run-line.mjs).
// No agent runs on this machine, and with this host gone the TUI has nowhere to send a word: it starts none of its own.
//
// The wire is Muse's session protocol (MSP) of the pinned release: JSON-RPC, a line each, on a Unix socket. The session's
// history goes once, as the snapshot `session/resume` answers with; what happens after goes as `item/*` and `turn/*`.
//
// `agentrun muse` (muse.mjs) starts the run and opens the line; the TUI ends with the command.
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isObject, partsOf, startRunLine, textOf, unseen } from "./run-line.mjs";

/** What the pinned release says of itself, held to by the TUI when it attaches. */
export const MUSE_SPEAKS = Object.freeze({
  version: "1.5.1",
  build: "68cc97be4d989546b472826b5a759532043a0d9f",
  fingerprint: "sha256:33703b4303bfe0605a52bb2b29607a34709f1cc25acc4e429b320079c97759d2",
  experimentalFingerprint: "sha256:25544b836f94c986c64e57467dbcd5b09c1db58aaba0e863dab51f479b2aa9cf",
});
export const NOT_OFFERED = "agentrun: the run decides this itself. From this terminal you can send it messages, and stop it with Esc";
export const NEW_RUN = "agentrun: a new conversation is a new run: start one with agentrun muse";
export const NO_SHELL = "agentrun: a command typed here is not run: ask the run to run it in its sandbox";
export const TEXT_ONLY = "agentrun: the run takes text alone from a terminal: no image or file is sent";

/** Muse's own provider that has no model and no sign-in: what the TUI is told the session is on. */
export const PROVIDER = "echo";
/** The largest line read from the TUI. */
const MAX_LINE = 16 << 20;
/** How long a turn shown for a message the run took is waited for: a paused run may take a while to start it. */
const SETTLED_MS = 60_000;
const LIMITS = { sandboxEnabled: true, sandboxNetwork: "proxy-only", writesEnabled: true, shellEnabled: true, workspaceTrusted: true };
const own = { mode: 0o600, flag: "wx" };

/** A call's line on screen: the tool's name and what it is on. Muse has words of its own for a command (`bash`) alone, and
 *  says "Ran" over one refused and never run too: one that `failed` goes to it as another tool, with a line that says so. */
function labelled(tool, args, failed = false) {
  const command = tool === "bash";
  if (command && !failed) return {};
  const on = isObject(args) ? Object.values(args).find((value) => typeof value === "string" && value.trim()) : undefined;
  const call = [...(command && on ? [] : [tool]), ...(on ? [on.trim().split("\n")[0].slice(0, 100)] : [])].join(" ");
  const words = failed ? `Failed: ${call}` : call;
  return { ...(command ? { tool: "command" } : {}), displayLabel: { active: words, done: words, neutral: words } };
}

/** Holds `path` locked for as long as this process lives, as Muse holds a live session's entry: with flock(2), which Node
 *  has no call for. macOS takes the lock as it opens a file; elsewhere `flock` (util-linux) takes it on this very open. */
function hold(path) {
  if (process.platform === "darwin") return openSync(path, constants.O_RDWR | constants.O_NONBLOCK | 0x20);
  const fd = openSync(path, "r+");
  const took = spawnSync("flock", ["-x", "-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
  if (took.status === 0) return fd;
  closeSync(fd);
  throw new Error(took.error?.code === "ENOENT" ? "flock was not found: it is in the util-linux package" : "the session's entry was not locked");
}

/** The folders under `data` (the TUI's XDG_DATA_HOME) and the session `runId` in them, up to its entry. */
function sessionFolders({ data, work, runId }) {
  const muse = join(data, "muse");
  const runtime = join(muse, "runtime", "muse");
  const saved = join(muse, "sessions", runId);
  // The TUI leaves a key of its own in `clients` before it speaks: the folder is this user's alone, and so is the socket.
  for (const dir of [join(runtime, "sessions"), join(runtime, "attach"), join(muse, "session-server", "clients"), saved]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(runtime, ".session-registry.mutation.lock"), "", own);
  // A saved session with nothing in it: that it started, and on which provider. Its content comes from this host.
  const at = Date.now() * 1000;
  const record = (sequence, type, payload) => JSON.stringify({ schema_version: 1, id: randomUUID(), stream: { kind: "session", id: runId }, sequence, recorded_at: at, record_type: "event", durability: "durable", causation_id: null, payload_type: type, payload_schema_version: 1, payload });
  const lines = [
    record(1, "session.started", { kind: "session_started", command_id: randomUUID(), previous_session_stream: null, background_tasks: "keep" }),
    record(2, "runtime.session.metadata", { kind: "metadata", record: { workspace_root: work, provider_id: PROVIDER, build: { sha: MUSE_SPEAKS.build.slice(0, 10), semver: MUSE_SPEAKS.version }, tool_surface_version: "2", workflow_authoring_profile: "v1" } }),
  ];
  writeFileSync(join(saved, "session.jsonl"), `${lines.join("\n")}\n`, own);
  return { muse, runtime, entry: join(runtime, "sessions", `${runId}.json`) };
}

/**
 * The host of run `runId`'s session, listed under `folder()` (made once the run's history is in) with the working folder
 * `work`, on the line `line` opens (startRunLine's options). Resolves once the run's conversation is read and the session can be attached to:
 * `{ attached, gone, closed, line, close() }`. `attached` resolves once the TUI has opened the session, `gone` once its
 * connection has ended; `closed` is the line's final close. `model`: the run's, where the caller knows it; `settledMs`:
 * SETTLED_MS; `log` takes each message the TUI sends (tests).
 */
export async function startMuseHost({ runId, folder, work, model, settledMs = SETTLED_MS, log = () => {}, ...line }) {
  let client; // the TUI's connection
  let ready = false; // it has the session's snapshot, and what the run does goes to it as it comes
  let shown = []; // the conversation as this terminal has it
  let cut = false; // its start is left out
  let early = []; // what the line said before the TUI took it
  let turn; // the turn on screen: { id, since }
  let running = false;
  let turns = 0;
  let sent = []; // the TUI's messages the run has not shown yet: { commandId, text }
  let calls = new Map(); // the calls on screen that have no result, by their id: their items
  let past; // the items of the snapshot being made, else what is drawn goes to the TUI
  let step = 1;
  let tasks = "";
  let timer;
  let attachedNow;
  const attached = new Promise((resolve) => (attachedNow = resolve));
  let goneNow;
  const gone = new Promise((resolve) => (goneNow = resolve));
  const at = new Date().toISOString();

  const write = (value) => void client?.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  const answer = (id, result) => write({ id, result });
  const refuse = (id, message, code = -32000) => write({ id, error: { code, message } });
  const cursor = () => `v1:${runId}:${step}`;
  const tell = (method, params) => {
    const record = { id: randomUUID(), sequence: ++step };
    write({ method, params: { sessionId: runId, viewCursor: cursor(), sourceRange: { stream: { kind: "session", id: runId }, first: record, last: record }, ...params }, emittedAtMs: Date.now() });
  };

  /** One item of the session, new or changed: `was` is it before. */
  const put = (item, was) => {
    const next = { itemId: randomUUID(), turnId: turn?.id ?? null, status: "completed", ...was, ...item, revision: (was?.revision ?? 0) + 1 };
    if (past) past.set(next.itemId, next);
    else tell(next.status !== "inProgress" ? "item/completed" : was ? "item/updated" : "item/started", { item: next });
    return next;
  };
  // Muse draws one "finalAnswer" a turn, and drops the next. Which text is a turn's last is known only when it ends, so
  // each goes as "commentary": Muse draws every one of them, and the same way.
  const agentText = (text) => put({ kind: "agentMessage", text, messagePhase: "commentary" });
  const note = (words) => (ready ? void agentText(words) : void early.push(words));

  const startTurn = (id = randomUUID()) => {
    turn = { id, since: Date.now() };
    if (!past) tell("turn/started", { turnId: id, commandId: id });
  };
  const endTurn = (terminal) => {
    if (!turn) return;
    const { id, since } = turn;
    turns++;
    turn = undefined;
    calls = new Map();
    if (!past) tell("turn/completed", { turnId: id, terminal, durationMs: Date.now() - since });
  };

  const callStart = (callId, tool, args, held) => {
    const was = calls.get(callId);
    if (was && Boolean(was.held) === held) return;
    const { held: _held, heldFor: _for, ...rest } = was ?? { kind: "toolCall", callId, tool, args: JSON.stringify(isObject(args) ? args : {}), ...labelled(tool, args) };
    calls.set(callId, put({ status: "inProgress", ...(held ? { held, heldFor: "approval" } : {}) }, rest));
  };
  const callEnd = ({ toolCallId, toolName, content, isError }) => {
    if (!calls.has(toolCallId)) callStart(toolCallId, toolName, {}, false);
    const { held: _held, heldFor: _for, ...was } = calls.get(toolCallId);
    calls.delete(toolCallId);
    const text = textOf(content);
    put({ status: isError ? "failed" : "completed", visibleOutput: text, ...(isError ? { failureReason: text, ...labelled(was.tool, JSON.parse(was.args), true) } : {}) }, was);
  };
  /** One message of the conversation, drawn: a person's starts a turn. */
  const draw = (message) => {
    shown.push(message);
    if (message.role === "user") {
      const text = textOf(message.content);
      const mine = sent.findIndex((one) => one.text.trim() === text.trim());
      const commandId = mine < 0 ? randomUUID() : sent.splice(mine, 1)[0].commandId;
      // The run takes a message only between turns, so this one's start is the last one's end. A turn shown for a message
      // the run has yet to start is no such turn: another's message that comes first is drawn in it.
      const early = turn !== undefined && sent.some((one) => one.commandId === turn.id);
      if (turn && turn.id !== commandId && !early) endTurn("completed");
      if (!turn) startTurn(commandId);
      return void put({ kind: "userMessage", text, commandId });
    }
    if (!turn && (past || running)) startTurn();
    if (message.role === "toolResult") return callEnd(message);
    for (const part of partsOf(message.content)) {
      if (part.type === "text" && part.text) agentText(part.text);
      else if (part.type === "thinking" && part.thinking) put({ kind: "reasoning", summary: [part.thinking] });
      else if (part.type === "toolCall") callStart(part.id, part.name, part.arguments, true);
    }
    if (message.stopReason === "error") agentText(`agentrun: ${message.errorMessage || "the turn failed"}`);
  };
  /** The run is idle: its turn ends on screen. */
  const settle = (terminal) => {
    running = false;
    clearTimeout(timer);
    endTurn(terminal);
  };

  const onHistory = ({ history, open, truncated, model: named }) => {
    model = typeof named === "string" ? named : model;
    const messages = history.filter((message) => isObject(message) && typeof message.role === "string");
    if (!ready) {
      early = early.filter((one) => typeof one === "string");
      return void ([shown, cut, running] = [messages, truncated === true, open === true]);
    }
    let rest = unseen(messages, shown);
    if (!rest) {
      note("agentrun: more was said while this terminal was away than it can show: here is the latest part");
      rest = messages;
    }
    running = open === true;
    rest.forEach(draw);
    if (!running) settle("completed");
  };
  const onEvent = (event) => {
    if (!ready) return void early.push(event);
    switch (event.type) {
      case "agent_start":
        return void (running = true);
      case "message_end":
        return isObject(event.message) ? draw(event.message) : undefined;
      case "tool_execution_start":
        if (!turn) startTurn();
        return callStart(event.toolCallId, event.toolName, event.args, false);
      case "tool_execution_end":
        return draw({ role: "toolResult", toolCallId: event.toolCallId, toolName: event.toolName, content: event.result?.content, isError: event.isError });
      case "agent_settled":
        return settle(event.aborted === true ? "cancelled" : "completed");
      case "background": {
        const list = (Array.isArray(event.tasks) ? event.tasks : []).map((task) => String(task?.description));
        if (list.join("\n") === tasks) return undefined;
        tasks = list.join("\n");
        return note(list.length ? `agentrun: still running in the background: ${list.join("; ").slice(0, 500)}` : "agentrun: nothing runs in the background now");
      }
      default:
        return undefined;
    }
  };

  const approvalMode = { mode: "onRequest", source: "startup", lastCommandId: null };
  const session = () => ({
    sessionId: runId, path: "", status: turn ? "active" : "idle", activeTurnId: turn?.id ?? null, createdAt: at, updatedAt: at, lastActivityAt: at, workspaceRoot: work, providerId: PROVIDER, modelId: model || "the run's model",
    turnCount: turns, forkedFrom: null, sideFrom: null, kind: "root", title: `AgentRun run ${runId}`, firstUserPrompt: null, approvalMode,
    permissionState: { profileId: ":ask-me", reviewerAuthority: "human", axes: { filesystem: "sandboxed", network: "off", approval: "onRequest", reviewer: "human" }, reviewerAttached: true },
    quiescent: !turn, createdByClient: { name: "agentrun", version: "1" }, currentLimits: LIMITS,
  });
  /** The session as it is now: the conversation so far, its last turn going on when the run works on it. */
  const open = (id) => {
    ready = false;
    [turn, calls, turns] = [undefined, new Map(), 0];
    past = new Map();
    if (cut) agentText("agentrun: only the latest part of this run's conversation is shown");
    shown.splice(0).forEach(draw);
    if (!running) endTurn();
    const items = [...past.values()];
    past = undefined;
    const activeTurn = turn ? { turnId: turn.id, commandId: turn.id } : null;
    const state = { items, activeTurn, queuedTurns: [], pendingApprovals: [], pendingUserInputs: [], monitorInbox: [], approvalMode, effectiveModel: null, goal: null, todoList: null, branch: null, name: null, tokenUsage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 }, turnCount: turns };
    answer(id, { session: session(), viewCursor: cursor(), history: { mode: "snapshot", items: null, snapshot: { schemaVersion: 1, viewCursor: cursor(), state } }, pendingRequests: [] });
    ready = true;
    attachedNow();
    for (const one of early.splice(0)) typeof one === "string" ? note(one) : onEvent(one);
  };

  const prompt = async (id, { commandId, input, userShell }) => {
    if (userShell) return refuse(id, NO_SHELL);
    if (!Array.isArray(input) || !input.length || input.some((part) => part?.type !== "text" || typeof part.text !== "string")) return refuse(id, TEXT_ONLY);
    const one = { commandId, text: input.map((part) => part.text).join("\n") };
    sent.push(one);
    const words = await run.send({ type: "prompt", message: one.text });
    if (words && sent.includes(one)) {
      sent = sent.filter((other) => other !== one);
      return refuse(id, words);
    }
    // While a turn goes on the message waits for its end, then has a turn of its own.
    const fresh = !turn || turn.id === commandId;
    answer(id, { commandId, status: "accepted", turnId: commandId, startedNewTurn: fresh, disposition: fresh ? "started" : "queued" });
    if (turn) return undefined;
    // Taken, and shown as going on until the run says more: one paused may take a while to start it.
    startTurn(commandId);
    clearTimeout(timer);
    timer = setTimeout(() => running || endTurn("completed"), settledMs);
    return timer.unref();
  };
  const interrupt = async (id, { commandId, turnId }) => {
    const words = await run.send({ type: "abort" });
    if (words) return refuse(id, words);
    answer(id, { commandId, turnId, status: "accepted" });
    // No turn of the run's to stop: the one shown is a message's it has taken and not started. That stays with the run.
    if (!running) settle("cancelled");
  };

  const answers = {
    initialize: () => ({
      serverInfo: { name: "muse", version: MUSE_SPEAKS.version }, userAgent: `muse-build/${MUSE_SPEAKS.version} (serve; ${process.platform}-${process.arch}; build ${MUSE_SPEAKS.build})`, museHome: join(data, "muse"), platformFamily: "unix", platformOs: process.platform === "darwin" ? "macos" : "linux",
      schema: { version: 1, fingerprint: MUSE_SPEAKS.fingerprint, experimentalFingerprint: MUSE_SPEAKS.experimentalFingerprint, compatibilityEpoch: 2 },
      grantedCapabilities: ["userShell", "peerMessaging"], experimentalApi: true, sessionDurability: "durable", sandboxAvailability: "available", maxLimits: LIMITS,
    }),
    "session/read": () => ({ session: session(), viewCursor: cursor(), history: { mode: "none", items: null, snapshot: null, noneReason: "excluded" }, pendingRequests: [] }),
    "approval/listPending": () => ({ approvals: [], userInputs: [] }),
    "mcpServer/readDisplayCatalog": () => ({ catalog: null }),
    "mcpServer/readStartupNotices": () => ({ settled: true, notices: [] }),
  };
  const onLine = (message) => {
    const { id, method, params = {} } = message;
    log(message);
    if (message.museClientCredential) return void client.write('{"museClientCredential":"accepted"}\n');
    if (id === undefined || method === undefined) return undefined;
    if (params.sessionId !== undefined && params.sessionId !== runId) return refuse(id, NEW_RUN);
    if (method === "session/resume") return open(id);
    if (method === "turn/start") return prompt(id, params);
    if (method === "turn/interrupt") return interrupt(id, params);
    if (method === "session/userShell") return refuse(id, NO_SHELL);
    if (/^session\/(start|fork|side)/.test(method)) return refuse(id, NEW_RUN);
    return answers[method] ? answer(id, answers[method]()) : refuse(id, NOT_OFFERED, -32601);
  };

  // One TUI, the command's: any other connection is let go.
  const server = createServer((socket) => {
    if (client) return void socket.destroy();
    client = socket.setEncoding("utf8");
    let held = "";
    socket.on("error", () => {}).on("close", () => goneNow());
    socket.on("data", (chunk) => {
      const lines = (held + chunk).split("\n");
      held = lines.pop();
      if (held.length > MAX_LINE) return void socket.destroy();
      for (const text of lines) {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          continue;
        }
        if (isObject(message)) onLine(message);
      }
    });
  });

  const run = await startRunLine({ ...line, onHistory, onEvent, note });
  let data;
  let lock;
  const close = () => {
    clearTimeout(timer);
    run.close();
    client?.destroy();
    server.close();
    if (lock !== undefined) closeSync(lock);
    lock = undefined;
  };
  try {
    data = folder();
    const { runtime, entry } = sessionFolders({ data, work, runId });
    const socket = `attach-run-${randomBytes(8).toString("hex")}.sock`;
    await new Promise((resolve, reject) => server.once("error", reject).listen(join(runtime, "attach", socket), resolve));
    writeFileSync(entry, JSON.stringify({ schema_version: 1, session_id: runId, session_name: null, endpoint_hint: `ms-${randomBytes(6).toString("hex")}.sock`, attach_endpoint: socket, workspace_label: "work", target_eligibility: "message_capable", process_generation_hint: `pid=${process.pid}`, binary_version: MUSE_SPEAKS.version, opened_by: "tui" }), own);
    lock = hold(entry);
  } catch (error) {
    close();
    throw error;
  }
  return { attached, gone, closed: run.closed, close, line: run };
}
