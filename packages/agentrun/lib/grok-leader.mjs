// The laptop half of `agentrun grok`: the stock Grok Build TUI, unmodified, as a client of a run on the grok harness. Grok
// can run as a thin client of a "leader", a process of its own that holds the agent, on a Unix socket. This file is that
// leader: it answers the TUI from the run's one line (run-line.mjs), and no agent runs on this machine.
//
// The wire is Grok's: a u32 length (big-endian) and JSON, `register`, `ping` and `control` of the leader's own, and `acp`,
// whose payload is an Agent Client Protocol message as text. A turn of the run is shown as Grok shows a turn of a shared
// session: `x.ai/queue/changed` names the prompt that runs, whoever sent it, `session/update` carries what it does, and
// its end is the answer to the TUI's own `session/prompt`, or `x.ai/session/prompt_complete` for anybody else's.
//
// `agentrun grok` (grok.mjs) starts the run and opens the line; grok-guard.mjs starts the TUI and ends it with the command.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { startRunLine } from "./run-line.mjs";

export const NOT_OFFERED = "agentrun: the run decides this itself. From this terminal you can send it messages, and stop it with Ctrl+C";
export const NEW_RUN = "agentrun: a new conversation is a new run: start one with agentrun grok";
export const NO_SHELL = "agentrun: a command typed here is not run: ask the run to run it in its sandbox";
export const TEXT_ONLY = "agentrun: the run takes text alone from a terminal: no image or file is sent";
export const SENT = "agentrun: the run already has this message: it can't be changed or taken back";

/** The largest message read from the TUI. */
const MAX_FRAME = 16 << 20;
/** How long an idle run's message, taken and not shown yet, is waited for: a paused run may take a while to start its turn. */
const SETTLED_MS = 60_000;
/** AgentRun's tools by the kind Grok draws each as. */
const KINDS = { bash: "execute", read: "read", write: "edit", edit: "edit", glob: "search", grep: "search", web_search: "search", web_fetch: "fetch" };

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const partsOf = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter(isObject) : []);
const textOf = (content) => partsOf(content).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
const textBlock = (text) => ({ type: "text", text });
/** What tells one message of the conversation from another, the same live and in a history. */
const keyOf = (message) => (message.role === "toolResult" ? `result ${message.toolCallId}` : createHash("sha256").update(JSON.stringify([message.role, message.content, message.errorMessage])).digest("base64"));

/** The messages of `history` after the last one in `shown`, or undefined when none of it follows what was shown. Both are
 *  the conversation up to some point, their starts perhaps left out, so the longest end of `shown` that `history` starts
 *  with is where they meet: words said twice are told apart by all that came before them. */
export function unseen(history, shown) {
  if (!shown.length) return history;
  const fresh = history.map(keyOf);
  const had = shown.map(keyOf);
  for (let from = 0; from < had.length; from++) if (had.length - from <= fresh.length && had.slice(from).every((key, i) => key === fresh[i])) return history.slice(had.length - from);
  // Something of it was shown another way: its last messages alone.
  const tail = had.slice(-8);
  for (let end = fresh.length; end > 0; end--) {
    const from = Math.max(0, end - tail.length);
    if (fresh.slice(from, end).every((key, i) => key === tail[tail.length - (end - from) + i])) return history.slice(end);
  }
  return undefined;
}

/** A tool call as Grok draws one: a command by itself, any other tool by its name and what it is given. */
function callOf(name, args) {
  const input = isObject(args) ? args : {};
  const kind = KINDS[name] ?? "other";
  const said = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url;
  const path = kind === "read" || kind === "edit" ? input.file_path ?? input.path : undefined;
  return { title: kind === "execute" && typeof said === "string" ? said : `${name}${typeof said === "string" ? ` ${said}` : ""}`.slice(0, 200), kind, rawInput: input, ...(typeof path === "string" ? { locations: [{ path }] } : {}) };
}

/**
 * The leader for run `runId` on the Unix socket at `path`, on the line `line` opens (startRunLine's options). Resolves
 * once the run's conversation is read: `{ fd, attached, gone, closed, line, close() }`. `fd` is the listener's,
 * for the guard; `attached` resolves once the TUI has registered, `gone` once its connection has ended (it holds one for
 * as long as it runs); `closed` is the line's final close. `model`: the run's, where
 * the caller knows it; `settledMs`: SETTLED_MS; `log` takes each message the TUI sends (tests).
 */
export async function startGrokLeader({ runId, path, model, settledMs = SETTLED_MS, log = () => {}, ...line }) {
  let client; // the TUI's connection
  let ready = false; // its session is open, and what the run does goes to it as it comes
  let shown = []; // the conversation as this terminal has it
  let cut = false; // its start is left out
  let early = []; // what the line said before the TUI took it
  let goLive; // once the session is open: its live part
  let turn; // the turn on screen: { promptId, request? }, `request` the TUI's own waiting one
  let running = false;
  let own = []; // the TUI's prompts no turn has shown yet: { request, promptId, text, taken }
  let calls = new Set(); // the calls on screen that have no result
  let said = false; // the last thing drawn was text of the agent's: a new message starts a paragraph
  let tasks = "";
  let timer;
  let attachedNow;
  const attached = new Promise((resolve) => (attachedNow = resolve));
  let goneNow;
  const gone = new Promise((resolve) => (goneNow = resolve));

  const frame = (value) => {
    const body = Buffer.from(JSON.stringify(value));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    client?.write(Buffer.concat([size, body]));
  };
  const acp = (message) => frame({ type: "acp", payload: JSON.stringify({ jsonrpc: "2.0", ...message }) });
  const answer = (id, result) => acp({ id, result });
  const refuse = (id, message, code = -32000) => acp({ id, error: { code, message } });
  const update = (body) => acp({ method: "session/update", params: { sessionId: runId, update: body, ...(turn ? { _meta: { promptId: turn.promptId } } : {}) } });

  const agentText = (text) => {
    update({ sessionUpdate: "agent_message_chunk", content: textBlock(said ? `\n\n${text}` : text) });
    said = true;
  };
  const note = (words) => (ready ? agentText(words) : void early.push(words));
  /** Who runs and who waits, as the TUI's queue shows them. */
  const queue = (runningText) => acp({
    method: "_x.ai/queue/changed",
    params: { sessionId: runId, entries: own.map(({ promptId, text }, position) => ({ id: promptId, version: 0, kind: "prompt", text, position })), ...(turn ? { runningPromptId: turn.promptId, runningKind: "prompt", ...(runningText === undefined ? {} : { runningText }) } : {}) },
  });

  const endTurn = (stopReason = "end_turn") => {
    if (!turn) return;
    const { promptId, request } = turn;
    if (request !== undefined) answer(request, { stopReason, _meta: { promptId } });
    else acp({ method: "_x.ai/session/prompt_complete", params: { sessionId: runId, promptId, stopReason } });
    turn = undefined;
    said = false;
    queue();
  };
  /** A turn on screen for `text`, a message the run took: the TUI's own that said it, else somebody else's. */
  const startTurn = (text) => {
    endTurn();
    const mine = own.findIndex((one) => one.text.trim() === text.trim());
    turn = mine < 0 ? { promptId: randomUUID() } : own.splice(mine, 1)[0];
    said = false;
    queue(text);
  };
  /** Something the run does with no message on screen (it goes on by itself): a turn with no words. */
  const inTurn = () => void (ready && running && !turn && startTurn(""));

  const callStart = (toolCallId, name, args, status) => {
    if (calls.has(toolCallId)) return update({ sessionUpdate: "tool_call_update", toolCallId, status });
    calls.add(toolCallId);
    said = false;
    update({ sessionUpdate: "tool_call", toolCallId, status, ...callOf(String(name), args) });
  };
  const callEnd = (toolCallId, name, content, isError) => {
    if (!calls.has(toolCallId)) callStart(toolCallId, name, {}, "in_progress");
    calls.delete(toolCallId);
    // Its row changes in place, above what was said since it began: the next text still starts a paragraph.
    update({ sessionUpdate: "tool_call_update", toolCallId, status: isError ? "failed" : "completed", content: [{ type: "content", content: textBlock(textOf(content)) }] });
  };
  /** One message of the conversation, drawn; `live`: a person's starts a turn, else it is a line of the past. */
  const draw = (message, live) => {
    shown.push(message);
    if (message.role === "user") {
      const text = textOf(message.content);
      if (live) return startTurn(text);
      said = false;
      return update({ sessionUpdate: "user_message_chunk", content: textBlock(text), _meta: { promptId: randomUUID() } });
    }
    if (live) inTurn();
    if (message.role === "toolResult") return callEnd(message.toolCallId, message.toolName, message.content, message.isError === true);
    for (const part of partsOf(message.content)) {
      if (part.type === "text" && part.text) agentText(part.text);
      else if (part.type === "thinking" && part.thinking) update({ sessionUpdate: "agent_thought_chunk", content: textBlock(part.thinking) });
      else if (part.type === "toolCall") callStart(part.id, part.name, part.arguments, "pending");
    }
    if (message.stopReason === "error") agentText(`agentrun: ${message.errorMessage || "the turn failed"}`);
  };
  /** The TUI's messages the run took and has not shown, answered: nothing waits for them any more. */
  const letGo = (stopReason) => {
    for (const one of own.filter(({ taken }) => taken)) answer(one.request, { stopReason });
    own = own.filter(({ taken }) => !taken);
    queue();
  };
  /** The run is idle: its turn ends on screen, and a message of the TUI's it took and never showed is let go. */
  const settle = (aborted) => {
    running = false;
    endTurn(aborted ? "cancelled" : "end_turn");
    clearTimeout(timer);
    timer = setTimeout(() => running || letGo("end_turn"), settledMs);
    timer.unref();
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
    for (const message of rest) draw(message, true);
    if (!running) settle(false);
  };
  const onEvent = (event) => {
    if (!ready) return void early.push(event);
    switch (event.type) {
      case "agent_start":
        return void (running = true);
      case "message_end":
        return isObject(event.message) ? draw(event.message, true) : undefined;
      case "tool_execution_start":
        inTurn();
        return callStart(event.toolCallId, event.toolName, event.args, "in_progress");
      case "tool_execution_end":
        return draw({ role: "toolResult", toolCallId: event.toolCallId, toolName: event.toolName, content: event.result?.content, isError: event.isError }, true);
      case "agent_settled":
        return settle(event.aborted === true);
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

  /** The TUI's session, opened at its start and again from its own start screen: the conversation so far, up to the last
   *  message a person sent when the run works on it. That one's turn, and all that comes after, goes to the TUI once it
   *  has taken the session (its next message): a turn named before that is not shown as running. */
  const open = (id) => {
    endTurn();
    ready = false;
    calls = new Set();
    said = false;
    const messages = shown.splice(0);
    if (cut) agentText("agentrun: only the latest part of this run's conversation is shown");
    const from = running ? messages.findLastIndex((message) => message.role === "user") : -1;
    for (const message of from < 0 ? messages : messages.slice(0, from)) draw(message, false);
    const name = model || "the run's model";
    answer(id, { models: { currentModelId: name, availableModels: [{ modelId: name, name }] } });
    goLive = () => {
      goLive = undefined;
      ready = true;
      if (from >= 0) for (const message of messages.slice(from)) draw(message, true);
      inTurn();
      for (const one of early.splice(0)) typeof one === "string" ? note(one) : onEvent(one);
    };
  };

  /** A message not sent, in words: Grok draws its answer's while no turn is on screen, and nothing while one is. */
  const decline = (id, words) => {
    refuse(id, words);
    if (turn) note(words);
  };
  const prompt = async (id, params) => {
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    if (blocks.some((block) => block?._meta?.bash_command !== undefined)) return decline(id, NO_SHELL);
    if (!blocks.length || blocks.some((block) => block?.type !== "text" || typeof block.text !== "string")) return decline(id, TEXT_ONLY);
    const text = blocks.map((block) => block.text).join("\n");
    const one = { request: id, promptId: typeof params._meta?.promptId === "string" ? params._meta.promptId : randomUUID(), text, taken: false };
    own.push(one);
    queue();
    const words = await run.send({ type: "prompt", message: text });
    one.taken = true;
    if (words && own.includes(one)) {
      own = own.filter((other) => other !== one);
      decline(id, words);
      queue();
    } else if (!running) settle(false);
  };

  const onAcp = (message) => {
    const { id, method, params = {} } = message;
    log(message);
    if (method === undefined) return undefined;
    goLive?.();
    switch (method) {
      case "initialize":
        return answer(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false } }, authMethods: [{ id: "xai.api_key", name: "AgentRun" }], _meta: { defaultAuthMethodId: "xai.api_key" } });
      case "authenticate":
        return answer(id, {});
      case "session/load":
        return params.sessionId === runId ? open(id) : refuse(id, NEW_RUN);
      case "_x.ai/session/list": {
        // The start screen's list: this run alone.
        const updatedAt = new Date().toISOString();
        return answer(id, { result: { sessions: [{ sessionId: runId, cwd: params.cwd, summary: `AgentRun run ${runId}`, createdAt: updatedAt, updatedAt }] } });
      }
      case "session/new":
        return refuse(id, NEW_RUN);
      case "session/prompt":
        return void prompt(id, params);
      case "session/cancel":
        // It stops the turn that runs. A message the run has taken and not started yet stays with it.
        return void run.send({ type: "abort" }).then((words) => {
          if (words) return note(words);
          if (!turn) letGo("cancelled");
        });
      default:
        // Edits of its queue: the run has those messages, so the queue is said again as it is.
        if (/x\.ai\/queue\//.test(method)) return note(SENT), queue(), id === undefined ? undefined : refuse(id, SENT);
        if (id === undefined) return undefined;
        return /session\/(fork|resume|list)/.test(method) ? refuse(id, NEW_RUN) : refuse(id, NOT_OFFERED, -32601);
    }
  };
  const onFrame = (value) => {
    if (value.type === "register") {
      frame({ type: "registered", client_id: 1, ready: true, leader_protocol_version: 1, leader_binary_version: value.capabilities?.client_version ?? "", leader_capabilities: { control_v1: false } });
      return attachedNow();
    }
    if (value.type === "ping") return frame({ type: "pong" });
    if (value.type === "control") return frame({ type: "control_result", request_id: value.request_id, result: { Err: { code: "unsupported", message: NOT_OFFERED } } });
    return value.type === "acp" && typeof value.payload === "string" ? onAcp(JSON.parse(value.payload)) : undefined;
  };

  // One TUI, the guard's: the folder the socket is in is this user's alone, and any other connection is let go.
  const server = createServer((socket) => {
    if (client) return void socket.destroy();
    client = socket;
    let held = Buffer.alloc(0);
    socket.on("error", () => {}).on("close", () => goneNow());
    socket.on("data", (chunk) => {
      held = held.length ? Buffer.concat([held, chunk]) : chunk;
      while (held.length >= 4) {
        const size = held.readUInt32BE(0);
        if (size > MAX_FRAME) return void socket.destroy();
        if (held.length < 4 + size) return;
        const body = held.subarray(4, 4 + size).toString("utf8");
        held = held.subarray(4 + size);
        try {
          onFrame(JSON.parse(body));
        } catch {
          // No message of the TUI's this leader reads: passed over.
        }
      }
    });
  });

  const run = await startRunLine({ ...line, onHistory, onEvent, note });
  const close = () => {
    clearTimeout(timer);
    run.close();
    client?.destroy();
    server.close();
  };
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(path, resolve));
  } catch (error) {
    close();
    throw error;
  }
  return { fd: server._handle?.fd, attached, gone, closed: run.closed, close, line: run };
}
