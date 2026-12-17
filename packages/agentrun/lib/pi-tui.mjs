// `agentrun pi`'s TUI (EXPERIMENTAL, pi.mjs): a pane's pi session drawn on this machine with pi's own components (its
// editor, its messages, its tool calls and their renderers, its dialogs), the session itself running on AgentRun's
// runner as `pi --mode rpc`. This is a client alone: it holds no model key, runs no tool and reads no file of this
// machine's; what the person types is sent as pi's RPC commands over the attach's WebSocket, and pi's events are drawn
// as they come, as pi's interactive mode draws them.
//
// At each attach (the first, and each again after the connection went) the screen is drawn anew from the session's
// messages (get_messages) and state (get_state); events before that answer are already in it and are dropped, events
// after it are drawn on top. A turn streaming at the attach shows from its next change on. The editor is this
// machine's: while the session is away (reconnecting), what is typed stays in it. The first attach opens what the
// command asked for (`open`): a new session, pi's pick of an earlier one, or the session as it was left.
// pi's components (`P`) and its terminal UI (`T`), this package's own dependencies at the version of the pi the server
// runs on its runners (release-preflight.mjs launcherPins: one copy of each in an install).
import * as P from "@earendil-works/pi-coding-agent";
import * as T from "@earendil-works/pi-tui";
/** Parses a tool call's arguments as they stream, so a call being written is drawn with what it has so far. */
import { ToolCallArgumentsStream } from "@earendil-works/pi-ai";
/** The words of a run's pause a person ends (the workspace out of credits, the run's spend cap), as the CLI says them. */
import { capPause, dollars, fundsLine, fundsPaused, fundsPauseLines } from "./follow.mjs";

/** The status key AgentRun's pane extension of pi says a session switch on (the server's runner/pi-pane-extension.ts
 *  SESSION_STATUS; pi.test.mjs holds the two equal): the TUI draws the session anew at it. */
export const SESSION_STATUS = "agentrun.session";

/** The type of the server's own line that a dialog pi asked is closed (another TUI answered it, or its timeout passed;
 *  the server's runner/pi-attach.ts DIALOG_CLOSED, which pi.test.mjs holds equal): this TUI closes its copy. */
export const DIALOG_CLOSED = "agentrun_dialog_closed";

/** The folder the session's tools work in (the sandbox's, pi-pane-extension.ts). */
export const CWD = "/workspace";

const DIM = (text) => `\x1b[2m${text}\x1b[22m`;
const RED = (text) => `\x1b[31m${text}\x1b[39m`;
const YELLOW = (text) => `\x1b[33m${text}\x1b[39m`;
/** The methods of pi's extension_ui_request that are a dialog pi waits on an answer to. */
const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

/** The keys of pi's interactive mode this TUI has, on pi's default keys. */
const APP_KEYS = {
  "app.interrupt": { defaultKeys: "escape", description: "Stop the turn" },
  "app.clear": { defaultKeys: "ctrl+c", description: "Clear the editor (twice: leave)" },
  "app.exit": { defaultKeys: "ctrl+d", description: "Leave, the session going on" },
  "app.tools.expand": { defaultKeys: "ctrl+o", description: "Show tools' whole output" },
  "app.message.followUp": { defaultKeys: "alt+enter", description: "Queue a message for after the turn" },
  "app.thinking.cycle": { defaultKeys: "shift+tab", description: "Next thinking level" },
};

const HELP = [
  "Enter sends; while a turn runs it steers it, Alt+Enter queues for after it. Esc stops the turn.",
  "!command runs a command in the agent's sandbox (!!command: kept out of the model's context).",
  "/model [id]  /thinking [level]  /compact [instructions]  /new  /resume  /tree  /name NAME  /quit",
  "/raise-cap [USD] raises the run's spend cap (asks for it when not given): only when you ask, never by itself.",
  "Ctrl+O shows tools' whole output; Shift+Tab changes the thinking level; Ctrl+D leaves (the session goes on).",
].join("\n");

/** Each streaming tool call's argument parser, kept off the call so the raw text never reaches what is drawn. */
const argumentStreams = new WeakMap();

/** pi's assistant message streaming event (pi-ai's AssistantMessageEvent, as pi's RPC sends it: no partial) applied to
 *  `message`, the message as drawn so far. A part the client missed (it attached mid-message) is started from its
 *  first event it sees. */
export function applyAssistantEvent(message, event) {
  const content = message.content;
  const at = event.contentIndex;
  switch (event.type) {
    case "text_start":
      content[at] = { type: "text", text: "" };
      break;
    case "text_delta":
      if (content[at]?.type !== "text") content[at] = { type: "text", text: "" };
      content[at].text += event.delta;
      break;
    case "text_end":
      content[at] = { type: "text", text: event.content };
      break;
    case "thinking_start":
      content[at] = { type: "thinking", thinking: "" };
      break;
    case "thinking_delta":
      if (content[at]?.type !== "thinking") content[at] = { type: "thinking", thinking: "" };
      content[at].thinking += event.delta;
      break;
    case "thinking_end":
      content[at] = { type: "thinking", thinking: event.content };
      break;
    case "toolcall_start":
      content[at] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {} };
      break;
    case "toolcall_delta": {
      const call = content[at];
      if (call?.type !== "toolCall") break;
      // The arguments so far, partial JSON included, so a bash call shows its command while the model writes it.
      let stream = argumentStreams.get(call);
      if (!stream) argumentStreams.set(call, (stream = new ToolCallArgumentsStream()));
      call.arguments = stream.append(event.delta);
      break;
    }
    case "toolcall_end":
      content[at] = event.toolCall;
      break;
    default:
      break;
  }
  return message;
}

/** The message as pi's components take it: the parts the client has, in order. */
const drawable = (message) => ({ ...message, content: message.content.filter(Boolean).map(({ json: _json, ...part }) => part) });

/** What a submitted line asks: `{ rpc, resync }` a command of pi's RPC (resync: the screen drawn anew from the session
 *  once it is answered), `{ bash, excludeFromContext }` a person's command, `{ local, arg }` this TUI's own
 *  (model, thinking, help, quit), or undefined for nothing. While a turn runs, text steers it, or with `followUp` waits
 *  for its end. A slash command not of this TUI's goes to pi as typed: an extension's, or else text for the model. */
export function commandFor(text, { streaming = false, followUp = false } = {}) {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("!")) {
    const excludeFromContext = trimmed.startsWith("!!");
    const command = trimmed.slice(excludeFromContext ? 2 : 1).trim();
    return command ? { bash: command, excludeFromContext } : undefined;
  }
  const slash = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (slash) {
    const [, name, rest] = slash;
    const arg = rest?.trim() || undefined;
    switch (name) {
      case "model":
      case "thinking":
      case "help":
      case "raise-cap":
        return { local: name, arg };
      case "quit":
      case "exit":
        return { local: "quit" };
      case "new":
        return { rpc: { type: "new_session" }, resync: true };
      case "compact":
        return { rpc: { type: "compact", ...(arg ? { customInstructions: arg } : {}) }, resync: true };
      case "name":
        return arg ? { rpc: { type: "set_session_name", name: arg } } : { local: "help" };
      case "resume":
      case "tree":
        return { rpc: { type: "prompt", message: trimmed }, resync: true };
      default:
        break;
    }
  }
  if (streaming) return { rpc: { type: followUp ? "follow_up" : "steer", message: text } };
  return { rpc: { type: "prompt", message: text } };
}

/** A token count as the footer shows it: 950, 12.3k, 1.2M. */
const count = (n) => (n < 1_000 ? `${n}` : n < 1_000_000 ? `${(n / 1_000).toFixed(n < 10_000 ? 1 : 0)}k` : `${(n / 1_000_000).toFixed(1)}M`);

/** The session's usage as the footer says it, as pi's own footer does: tokens in and out, the prompt cache's reads (R) and
 *  writes (W) when there are any, and its cost at the model's price (its cache's included). */
export const usageLine = (stats) =>
  [`in ${count(stats.tokens.input)}`, `out ${count(stats.tokens.output)}`, ...(stats.tokens.cacheRead ? [`R${count(stats.tokens.cacheRead)}`] : []), ...(stats.tokens.cacheWrite ? [`W${count(stats.tokens.cacheWrite)}`] : []), `$${stats.cost.toFixed(3)}`].join(" ");

/** The footer's line at `width` columns: its parts two spaces apart, on one line at any width. Parts with a `drop` rank
 *  go first when the line is too wide, lowest rank first (the folder, always /workspace; the session's name; the
 *  context share), and what still doesn't fit is cut. The model, usage and link state stay longest. */
export const footerLine = (parts, width) => {
  let kept = parts.filter((part) => part.text);
  const line = () => kept.map((part) => part.text).join("  ");
  for (const rank of [...new Set(kept.map((part) => part.drop).filter((drop) => drop !== undefined))].sort((a, b) => a - b)) {
    if (T.visibleWidth(line()) <= width) break;
    kept = kept.filter((part) => part.drop !== rank);
  }
  return T.truncateToWidth(line(), Math.max(1, width));
};

/** The footer: `footerLine` of its parts, dim, one column in from each side. */
class Footer {
  parts = [];
  render(width) {
    return [` ${DIM(footerLine(this.parts, width - 2))}`];
  }
  invalidate() {}
}

/** An aborted reply that says nothing but the abort, after a tool call that failed: the call's own abort said it (bash's
 *  "Command aborted"), and pi, its signal already aborted, still asks the model once more and has that request end at
 *  once. Drawn as nothing, so the abort is said once. */
export const saidByTool = (message, before) =>
  message.stopReason === "aborted" &&
  before?.role === "toolResult" &&
  before.isError === true &&
  !message.content.some((part) => part.type === "toolCall" || (part.type === "text" && part.text.trim()) || (part.type === "thinking" && part.thinking?.trim()));

const userText = (message) => (typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""));

/** A tool result's text, its text parts joined. */
const resultText = (result) => (result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");

/** A web tool's answer as the agentrun MCP server writes it: a line of JSON, then lines for the model (a provider that
 *  gave no page, where this part is in the page, the line asking for citations). Undefined for any other text (an
 *  error the MCP call itself answered). */
function webAnswer(text) {
  const [head, ...rest] = text.split("\n");
  try {
    const json = JSON.parse(head);
    return json && typeof json === "object" ? { json, notes: rest.filter((line) => line.trim()) } : undefined;
  } catch {
    return undefined;
  }
}

/** Lines of `lines` shown: all expanded, else the first `n`, with pi's own "(N more lines, to expand)". */
function preview(lines, n, expanded, theme, paint = (line) => theme.fg("toolOutput", line)) {
  const shown = expanded ? lines : lines.slice(0, n);
  const more = lines.length - shown.length;
  const tail = more > 0 ? [`${theme.fg("muted", `... (${more} more lines,`)} ${P.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`] : [];
  return [...shown.map(paint), ...tail];
}

const PREVIEW_LINES = 3;
const nonEmpty = (text) => (text ?? "").split("\n").filter((line) => line.trim());

/** The agentrun MCP server's web_fetch, drawn as a person reads it (its answer is JSON for the model, hundreds of links
 *  among it): the URL; then the page's title, status and length, the start of its text, where this part is in the
 *  page and the offset that reads on, its links counted; expanded, its whole text and every link. */
const webFetch = {
  renderCall(args, theme, context) {
    const text = context.lastComponent ?? new T.Text("", 0, 0);
    const at = args?.offset ? theme.fg("muted", ` (from ${args.offset})`) : "";
    const objective = args?.objective ? theme.fg("muted", ` for "${args.objective}"`) : "";
    text.setText(`${theme.fg("toolTitle", theme.bold("web_fetch"))} ${theme.fg("accent", args?.url ?? "")}${at}${objective}`);
    return text;
  },
  renderResult(result, options, theme, context) {
    const text = context.lastComponent ?? new T.Text("", 0, 0);
    text.setText(webFetchLines(resultText(result), options.expanded, theme).join("\n"));
    return text;
  },
};

/** webFetch's result, as lines. */
export function webFetchLines(answerText, expanded, theme) {
  const answer = webAnswer(answerText);
  if (!answer) return preview(nonEmpty(answerText), PREVIEW_LINES, expanded, theme);
  const page = answer.json;
  const notes = answer.notes.map((line) => theme.fg("muted", line));
  if (!page.ok) return [theme.fg("warning", [page.status ? `HTTP ${page.status}` : undefined, page.refused ?? page.error ?? "no page"].filter(Boolean).join(": ")), ...notes];
  const facts = [page.status ? `${page.status}` : undefined, typeof page.chars === "number" ? `${page.chars.toLocaleString("en-US")} chars` : undefined, page.via ? `via ${page.via}` : undefined].filter(Boolean);
  const head = `${theme.fg("toolOutput", page.title || page.url || "")}${facts.length ? theme.fg("muted", ` · ${facts.join(" · ")}`) : ""}`;
  const body = Array.isArray(page.found)
    ? preview(page.found.map((chunk) => `[${chunk.offset ?? "?"}] ${nonEmpty(chunk.text ?? chunk.excerpt ?? "")[0] ?? ""}`), PREVIEW_LINES, expanded, theme)
    : preview(nonEmpty(page.text), PREVIEW_LINES, expanded, theme);
  const links = Array.isArray(page.links) ? page.links : [];
  const linkLines = !links.length ? [] : expanded ? [theme.fg("muted", `${links.length} links:`), ...links.map((link) => theme.fg("dim", `  ${typeof link === "string" ? link : (link.url ?? JSON.stringify(link))}`))] : [theme.fg("muted", `${links.length} links`)];
  return [head, ...body, ...notes, ...linkLines];
}

/** The agentrun MCP server's web_search: the objective; then the results' titles and URLs; expanded, their snippets. */
const webSearch = {
  renderCall(args, theme, context) {
    const text = context.lastComponent ?? new T.Text("", 0, 0);
    text.setText(`${theme.fg("toolTitle", theme.bold("web_search"))} ${theme.fg("accent", args?.objective ?? args?.query ?? "")}`);
    return text;
  },
  renderResult(result, options, theme, context) {
    const text = context.lastComponent ?? new T.Text("", 0, 0);
    text.setText(webSearchLines(resultText(result), options.expanded, theme).join("\n"));
    return text;
  },
};

/** webSearch's result, as lines. */
export function webSearchLines(answerText, expanded, theme) {
  const answer = webAnswer(answerText);
  if (!answer) return preview(nonEmpty(answerText), PREVIEW_LINES, expanded, theme);
  const found = answer.json;
  if ("error" in found) return [theme.fg("warning", String(found.error))];
  const results = Array.isArray(found.results) ? found.results : [];
  const head = theme.fg("muted", `${results.length} results${found.provider ? ` · ${found.provider}` : ""}${found.omitted ? ` · ${found.omitted} more cut` : ""}`);
  const lines = results.flatMap((hit) => [
    `${theme.fg("toolOutput", hit.title || hit.url)} ${theme.fg("dim", hit.url)}`,
    ...(expanded && hit.snippet ? [theme.fg("muted", `  ${hit.snippet}`)] : []),
  ]);
  return [head, ...preview(lines, 5, expanded, theme, (line) => line)];
}

/** The tools drawn here as pi's own are: pi's four, and the agentrun MCP server's web tools. The edit tool's call is
 *  drawn without its preview, which reads the file on this machine: the file is in the agent's sandbox. pi's own
 *  extension renderers would not do for the web tools: in RPC mode they run in pi, on the runner, and draw nothing
 *  here. */
function toolDefinitions() {
  const edit = P.createEditToolDefinition(CWD);
  return new Map([
    ["read", P.createReadToolDefinition(CWD)],
    ["write", P.createWriteToolDefinition(CWD)],
    ["edit", { ...edit, renderCall: (args, theme, context) => edit.renderCall(args, theme, { ...context, argsComplete: false }) }],
    ["bash", P.createBashToolDefinition(CWD)],
    ["mcp__agentrun__web_fetch", webFetch],
    ["mcp__agentrun__web_search", webSearch],
  ]);
}

let themed = false;

/** The screen: pi's components laid out as pi's interactive mode lays them out (the chat, queued messages, a status
 *  line, the editor or a dialog in its place, the footer), fed by `line` with each line of pi's RPC stream. `send`
 *  sends a command and resolves with its answer; `raw` sends a line that has none (a dialog's answer); `quit` leaves. */
export class PiScreen {
  constructor({ terminal, send, raw, quit, runId, raiseCap, consoleUrl }) {
    if (!themed) {
      P.initTheme(undefined, false);
      themed = true;
    }
    this.send = send;
    this.raw = raw;
    this.quit = quit;
    this.runId = runId;
    /** The raise of the run's cap the person asks for with /raise-cap: `(usd)` to `{ answer }` or `{ refused }`. */
    this.raiseCap = raiseCap;
    /** The server's console, where a refused raise says to add funds when its refusal names no link of its own. */
    this.consoleUrl = consoleUrl;
    /** The pause a person ends that the run is in, as last read (runRead): "balance", "budget" or undefined; and for
     *  "budget" its pending (the cap, what was spent, the suggested cap). */
    this.paused = undefined;
    this.cap = undefined;
    /** What the chat said of the pause in effect, said again when a dropped connection draws the chat anew (rebuild). */
    this.notice = undefined;
    this.keys = new T.KeybindingsManager({ ...T.TUI_KEYBINDINGS, ...APP_KEYS });
    T.setKeybindings(this.keys);
    this.ui = new T.TuiMainScreen(terminal);
    this.md = P.getMarkdownTheme();
    this.definitions = toolDefinitions();
    this.chat = new T.Container();
    this.pending = new T.Container();
    this.status = new T.Text("", 1, 0);
    this.editorBox = new T.Container();
    this.footer = new Footer();
    this.editor = new P.CustomEditor(this.ui, { borderColor: DIM, selectList: P.getSelectListTheme() }, this.keys, { paddingX: 1 });
    this.editorBox.addChild(this.editor);
    for (const part of [new T.Text(DIM(`pi on AgentRun, run ${runId}: its agent loop on the runner, its tools in the agent's sandbox. /help for keys.`), 1, 0), new T.Spacer(1), this.chat, this.pending, this.status, this.editorBox, this.footer]) this.ui.addChild(part);

    /** The session as last read: get_state's answer, its stats, the link to it. */
    this.state = {};
    this.stats = undefined;
    this.link = "attaching";
    this.statuses = new Map();
    this.working = false;
    this.expanded = false;
    this.streaming = undefined;
    this.tools = new Map();
    this.bashes = new Map();
    this.dialogs = [];
    this.syncing = undefined;
    /** The dialogs pi asked while the screen was read anew, shown once the read is answered. */
    this.held = [];
    this.lastClear = 0;
    this.n = 0;
    this.tag = crypto.randomUUID().slice(0, 8);

    this.editor.onSubmit = (text) => this.submit(text, false);
    this.editor.onAction("app.message.followUp", () => {
      const text = this.editor.getText();
      this.editor.setText("");
      this.submit(text, true);
    });
    this.editor.onEscape = () => {
      if (this.working) this.ask({ type: "abort" });
      else if (this.bashes.size) this.ask({ type: "abort_bash" });
    };
    this.editor.onAction("app.clear", () => {
      const now = Date.now();
      if (now - this.lastClear < 500) return this.quit("quit");
      this.lastClear = now;
      this.editor.setText("");
      this.ui.requestRender();
    });
    this.editor.onCtrlD = () => this.quit("quit");
    this.editor.onAction("app.tools.expand", () => {
      this.expanded = !this.expanded;
      for (const child of this.chat.children) child.setExpanded?.(this.expanded);
      this.ui.requestRender();
    });
    this.editor.onAction("app.thinking.cycle", () => this.ask({ type: "cycle_thinking_level" }, (data) => data && ((this.state.thinkingLevel = data.level), this.drawFooter())));
    this.ui.setFocus(this.editor);
    this.drawFooter();
  }

  start() {
    this.ui.start();
  }

  /** Stops the screen, as pi's own quit does: the keyboard protocol off first and the key events still on their way read
   *  and dropped (up to 1 s), so a leave's own key release (Ctrl+D's `CSI 100;5:3u`) never reaches the shell after. */
  async stop() {
    await this.ui.terminal.drainInput?.(1000);
    this.ui.stop();
  }

  /** A command's id, this TUI's alone: every TUI attached reads every answer pi sends, so another's (on another machine,
   *  or another process of the same id) must never be taken for this one's. */
  id() {
    return `tui-${this.tag}-${++this.n}`;
  }

  /** Sends `command`; its answer's data to `then`, a failure said in the chat. */
  ask(command, then) {
    this.send(command).then((answer) => {
      if (answer.success === false) return this.say(answer.error ?? `${command.type} failed`, "error");
      then?.(answer.data);
    }, (error) => this.say(error.message, "error"));
  }

  /** A line of the TUI's own in the chat. */
  say(text, kind = "info") {
    this.chat.addChild(new T.Spacer(1));
    this.chat.addChild(new T.Text(kind === "error" ? RED(text) : kind === "warning" ? YELLOW(text) : DIM(text), 1, 0));
    this.ui.requestRender();
  }

  /** The link's state: attaching, attached, reconnecting (the session away), or a phase the server says. */
  setLink(link) {
    this.link = link;
    this.drawFooter();
  }

  drawFooter() {
    const model = this.state.model ? `${this.state.model.id}${this.state.thinkingLevel && this.state.thinkingLevel !== "off" ? ` (${this.state.thinkingLevel})` : ""}` : "";
    const tokens = this.stats ? usageLine(this.stats) : "";
    const context = this.stats?.contextUsage?.percent != null ? `${Math.round(this.stats.contextUsage.percent)}% context` : "";
    const name = this.state.sessionName ? `"${this.state.sessionName}"` : "";
    const link = this.link === "attached" ? "" : YELLOW(this.link);
    this.footer.parts = [{ text: CWD, drop: 1 }, { text: name, drop: 2 }, { text: model }, { text: tokens }, { text: context, drop: 3 }, ...[...this.statuses.values()].map((text) => ({ text })), { text: link }];
    this.ui.requestRender();
  }

  drawStatus() {
    this.status.setText(
      this.paused === "balance" ? YELLOW("Paused: the workspace is out of credits. The run resumes by itself once it is funded.")
        : this.paused === "budget" ? YELLOW(`Paused at the run's spend cap: /raise-cap ${capPause(this.runId, this.cap).suggested ?? "USD"} raises it.`)
          : this.working ? DIM("Working. Esc stops the turn; Enter steers it.") : "",
    );
    this.ui.requestRender();
  }

  /** A read of the run (pi.mjs reads it while the TUI is attached): a pause a person ends said once as it starts, in
   *  the chat and on the status line, and the run's resume said once it goes on. Paused for funds (hosted's pending kind
   *  balance), where to add them, and the TUI stays attached: the run resumes by itself once the workspace is funded.
   *  At its spend cap (budget), what it spent of which cap and how to raise it: /raise-cap here, or the CLI's
   *  raise-cap. Nothing here raises a cap or asks for one. */
  runRead(run) {
    const waiting = run?.status === "input_required";
    const paused = fundsPaused(run) ? "balance" : waiting && run.pending?.kind === "budget" ? "budget" : undefined;
    // The cap a raise asks for follows every read: a raised run can reach its new cap before the next one. The status line
    // is drawn again only when what it says of the pause changes, so a read never covers a compaction's or a retry's notice.
    const suggested = (pending) => capPause(this.runId, pending).suggested;
    const moved = paused === "budget" && suggested(run.pending) !== suggested(this.cap);
    this.cap = paused === "budget" ? run.pending : undefined;
    if (paused === this.paused) return void (moved && this.drawStatus());
    const was = this.paused;
    this.paused = paused;
    this.notice = undefined;
    if (paused === "balance") this.notice = fundsPauseLines(this.runId, run.pending).map((line) => line.trim()).join("\n");
    else if (paused === "budget") {
      const { spent, suggested, command, console } = capPause(this.runId, run.pending);
      this.notice = `Run ${this.runId} is paused at its spend cap${spent ? `: ${spent}` : ""}. Raise it with /raise-cap ${suggested ?? "USD"}${suggested === undefined ? "" : " (the suggested cap)"}, or \`${command}\`${console ? `, or in the console at ${console}` : ""}; it goes on from where it stopped.`;
    } else if (was && !waiting && run?.status !== "paused") this.say(`Run ${this.runId} resumed.`);
    if (this.notice) this.say(this.notice, "warning");
    this.drawStatus();
  }

  /** /raise-cap: the run's new cap, the person's own ask. With no cap given, a dialog asks for it, the suggested one (the
   *  budget pause's) filled in. A cap that is not dollars above 0 is never sent. */
  raise(arg) {
    const command = `agentrun runs raise-cap ${this.runId} --max-cost-usd USD`;
    if (!this.raiseCap) return this.say(`The cap is raised with \`${command}\`.`, "warning");
    if (arg === undefined) {
      const suggested = capPause(this.runId, this.cap).suggested;
      const component = new P.ExtensionInputComponent("The run's new spend cap, in dollars", undefined, (value) => (this.closeDialog(component), value.trim() && this.raise(value.trim())), () => this.closeDialog(component), { tui: this.ui, ...(suggested === undefined ? {} : { initialValue: String(suggested) }) });
      return this.dialog(component);
    }
    const usd = Number(arg);
    if (!/^\d+(\.\d+)?$/.test(arg) || !(usd > 0)) return this.say(`/raise-cap ${arg}: dollars above 0.`, "error");
    this.raiseCap(usd).then((raised) => {
      const refused = raised?.refused;
      if (refused) return this.say(fundsLine(refused, this.consoleUrl, "then raise the cap again") ?? `The cap was not raised: ${refused.code}: ${refused.message}`, "error");
      if (!raised?.answer) return this.say("The cap was not raised: the server did not answer.", "error");
      // The answer says whether a paused run goes on. A working run's raise answers resumed false too (it holds from the
      // run's next step, which the server's note says): only a run paused at its cap that stays paused is told to raise it
      // again (a raise already taken, or one its turn cannot fund).
      const { resumed, note, status } = raised.answer;
      const said = typeof note === "string" && note.trim() ? ` ${note.trim()}` : "";
      if (resumed === true) return this.say(`Cap raised to ${dollars(usd)}; the run goes on.${said}`);
      const stillPaused = resumed === false && !said && (status === "input_required" || (status === undefined && this.paused === "budget"));
      if (stillPaused) return this.say(`Cap raised to ${dollars(usd)}, but the run is still paused at it: /raise-cap a higher cap for it to go on.`, "warning");
      this.say(`Cap raised to ${dollars(usd)}.${said}`);
    }, (error) => this.say(`The cap was not raised: ${error.message}`, "error"));
  }

  refreshStats() {
    this.send({ type: "get_session_stats" }).then((answer) => {
      if (answer.success) (this.stats = answer.data), this.drawFooter();
    }, () => undefined);
  }

  /** The session's connection is up: the screen drawn anew from it. Events until get_messages is answered are dropped
   *  (the messages hold them). A dialog shown is closed: the server sends the open ones again. */
  attached() {
    this.setLink("attached");
    for (const dialog of this.dialogs.splice(0)) dialog.component.dispose?.();
    this.showDialog();
    this.resync();
  }

  /** The screen drawn anew from the session as it is now: its state, then its messages (events until they are answered
   *  are dropped: the messages hold them). */
  resync() {
    const cut = this.id();
    this.syncing = cut;
    this.send({ type: "get_state" }).then((answer) => {
      if (!answer.success) return;
      this.state = answer.data;
      this.working = Boolean(answer.data.isStreaming);
      this.drawStatus();
      this.drawFooter();
    }, () => undefined);
    this.send({ type: "get_messages", id: cut }).catch(() => undefined);
    this.refreshStats();
  }

  /** The connection went: the editor stays, what is sent waits for the session. A dialog held through the read is
   *  dropped: the next attach sends the open ones again. */
  detached(why) {
    this.syncing = undefined;
    this.held = [];
    this.setLink(why);
  }

  submit(text, followUp) {
    const asked = commandFor(text, { streaming: this.working, followUp });
    if (!asked) return;
    // A raise of the cap goes to the server's API, not the session: it needs no attach.
    if (this.link !== "attached" && asked.local !== "quit" && asked.local !== "help" && asked.local !== "raise-cap") {
      this.editor.setText(text);
      this.say("Not attached: the text stays in the editor until the session is back.", "warning");
      return;
    }
    this.editor.addToHistory?.(text.trim());
    if (asked.local === "quit") return this.quit("quit");
    if (asked.local === "help") return this.say(HELP);
    if (asked.local === "model") return this.pickModel(asked.arg);
    if (asked.local === "thinking") return this.pickThinking(asked.arg);
    if (asked.local === "raise-cap") return this.raise(asked.arg);
    if (asked.bash) return this.runBash(asked.bash, asked.excludeFromContext);
    this.ask(asked.rpc, () => {
      if (asked.resync) this.attached();
      if (asked.rpc.type === "set_session_name") (this.state.sessionName = asked.rpc.name), this.drawFooter();
    });
  }

  runBash(command, excludeFromContext) {
    const id = this.id();
    const component = new P.BashExecutionComponent(command, this.ui, excludeFromContext);
    this.chat.addChild(new T.Spacer(1));
    this.chat.addChild(component);
    this.bashes.set(id, component);
    this.ui.requestRender();
    this.send({ type: "bash", command, excludeFromContext, id }).then((answer) => {
      this.bashes.delete(id);
      if (!answer.success) return component.setComplete(undefined, false), this.say(answer.error ?? "the command failed", "error");
      const ran = answer.data;
      component.setComplete(ran.exitCode, ran.cancelled, ran.truncated ? { truncated: true } : undefined, ran.fullOutputPath);
      this.ui.requestRender();
    }, (error) => (this.bashes.delete(id), component.setComplete(undefined, true), this.say(error.message, "error")));
  }

  pickModel(arg) {
    this.ask({ type: "get_available_models" }, ({ models }) => {
      const names = models.map((model) => `${model.provider}/${model.id}`);
      const set = (name) => {
        const model = models[names.indexOf(name)] ?? models.find((one) => one.id === name);
        if (!model) return this.say(`No model ${name}: ${names.join(", ")}`, "error");
        this.ask({ type: "set_model", provider: model.provider, modelId: model.id }, (data) => ((this.state.model = data), this.drawFooter()));
      };
      if (arg) return set(arg);
      this.dialog(new P.ExtensionSelectorComponent("Model", names, (name) => (this.closeDialog(), set(name)), () => this.closeDialog(), { tui: this.ui }));
    });
  }

  pickThinking(arg) {
    this.ask({ type: "get_available_thinking_levels" }, ({ levels }) => {
      const set = (level) => this.ask({ type: "set_thinking_level", level }, () => ((this.state.thinkingLevel = level), this.drawFooter()));
      if (arg) return levels.includes(arg) ? set(arg) : this.say(`No thinking level ${arg}: ${levels.join(", ")}`, "error");
      this.dialog(new P.ThinkingSelectorComponent(this.state.thinkingLevel ?? "off", levels, (level) => (this.closeDialog(), set(level)), () => this.closeDialog()));
    });
  }

  /** A dialog in the editor's place, on top of any other. */
  dialog(component, id) {
    this.dialogs.push({ component, id });
    this.showDialog();
  }

  /** Dialog `id` closed elsewhere (DIALOG_CLOSED): taken off the screen, or out of those held through a read. */
  dialogClosed(id) {
    this.held = this.held.filter((request) => request.id !== id);
    const shown = this.dialogs.find((dialog) => dialog.id === id);
    if (shown) this.closeDialog(shown.component);
  }

  closeDialog(component) {
    const at = component === undefined ? this.dialogs.length - 1 : this.dialogs.findIndex((dialog) => dialog.component === component);
    if (at < 0) return;
    this.dialogs.splice(at, 1)[0].component.dispose?.();
    this.showDialog();
  }

  showDialog() {
    const top = this.dialogs.at(-1)?.component ?? this.editor;
    this.editorBox.clear();
    this.editorBox.addChild(top);
    this.ui.setFocus(top);
    this.ui.requestRender();
  }

  /** An extension's request (pi's RPC extension_ui_request): a dialog answered with extension_ui_response, or a
   *  notice. */
  extensionRequest(request) {
    const answer = (value) => this.raw({ type: "extension_ui_response", id: request.id, ...value });
    const close = (component) => () => this.closeDialog(component);
    switch (request.method) {
      case "select": {
        if (this.dialogs.some((dialog) => dialog.id === request.id)) return;
        const component = new P.ExtensionSelectorComponent(request.title, request.options, (value) => (close(component)(), answer({ value })), () => (close(component)(), answer({ cancelled: true })), { tui: this.ui });
        return this.dialog(component, request.id);
      }
      case "confirm": {
        if (this.dialogs.some((dialog) => dialog.id === request.id)) return;
        const component = new P.ExtensionSelectorComponent(`${request.title}\n${request.message ?? ""}`, ["Yes", "No"], (value) => (close(component)(), answer({ confirmed: value === "Yes" })), () => (close(component)(), answer({ confirmed: false })), { tui: this.ui });
        return this.dialog(component, request.id);
      }
      case "input": {
        if (this.dialogs.some((dialog) => dialog.id === request.id)) return;
        const component = new P.ExtensionInputComponent(request.title, request.placeholder, (value) => (close(component)(), answer({ value })), () => (close(component)(), answer({ cancelled: true })), { tui: this.ui });
        return this.dialog(component, request.id);
      }
      case "editor": {
        if (this.dialogs.some((dialog) => dialog.id === request.id)) return;
        const component = new P.ExtensionEditorComponent(this.ui, this.keys, request.title, request.prefill, (value) => (close(component)(), answer({ value })), () => (close(component)(), answer({ cancelled: true })));
        return this.dialog(component, request.id);
      }
      case "notify":
        return this.say(request.message, request.notifyType === "error" ? "error" : request.notifyType === "warning" ? "warning" : "info");
      case "set_editor_text":
        this.editor.setText(request.text ?? "");
        return this.ui.requestRender();
      case "setStatus":
        // A session switch, this TUI's or another's (the pane's extension says each one): the session drawn anew.
        if (request.statusKey === SESSION_STATUS) return void this.resync();
        if (request.statusText) this.statuses.set(request.statusKey, request.statusText);
        else this.statuses.delete(request.statusKey);
        return this.drawFooter();
      default:
        return undefined;
    }
  }

  tool(name, id, args) {
    const component = new P.ToolExecutionComponent(name, id, args, {}, this.definitions.get(name), this.ui, CWD);
    component.setExpanded(this.expanded);
    this.chat.addChild(component);
    this.tools.set(id, component);
    return component;
  }

  /** The chat drawn anew from the session's messages, as pi's interactive mode draws a session it opens. */
  rebuild(messages) {
    this.chat.clear();
    this.tools.clear();
    this.streaming = undefined;
    this.last = undefined;
    for (const message of messages) this.addMessage(message);
    // The pause in effect is no message of the session's: said again, so its link outlives a reconnect.
    if (this.notice) this.say(this.notice, "warning");
    this.ui.requestRender();
  }

  addMessage(message) {
    const before = this.last;
    this.last = message;
    switch (message.role) {
      case "user": {
        const text = userText(message);
        if (!text) return;
        if (this.chat.children.length) this.chat.addChild(new T.Spacer(1));
        this.chat.addChild(new P.UserMessageComponent(text, this.md));
        return;
      }
      case "assistant": {
        if (saidByTool(message, before)) return;
        this.chat.addChild(new P.AssistantMessageComponent(message, false, this.md));
        const failed = message.stopReason === "aborted" || message.stopReason === "error";
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const component = this.tool(part.name, part.id, part.arguments);
          if (failed) component.updateResult({ content: [{ type: "text", text: message.errorMessage || (message.stopReason === "aborted" ? "Operation aborted" : "Error") }], isError: true }), this.tools.delete(part.id);
        }
        return;
      }
      case "toolResult": {
        this.tools.get(message.toolCallId)?.updateResult(message);
        this.tools.delete(message.toolCallId);
        return;
      }
      case "bashExecution": {
        const component = new P.BashExecutionComponent(message.command, this.ui, message.excludeFromContext);
        if (message.output) component.appendOutput(message.output);
        component.setComplete(message.exitCode, message.cancelled, message.truncated ? { truncated: true } : undefined, message.fullOutputPath);
        this.chat.addChild(new T.Spacer(1));
        this.chat.addChild(component);
        return;
      }
      case "compactionSummary":
        this.chat.addChild(new T.Spacer(1));
        this.chat.addChild(new P.CompactionSummaryMessageComponent(message, this.md));
        return;
      case "branchSummary":
        this.chat.addChild(new T.Spacer(1));
        this.chat.addChild(new P.BranchSummaryMessageComponent(message, this.md));
        return;
      case "custom":
        if (message.display) this.chat.addChild(new P.CustomMessageComponent(message, undefined, this.md));
        return;
      default:
        return;
    }
  }

  /** One line of pi's RPC stream, parsed. */
  line(event) {
    if (event.type === "response") {
      if (event.id === this.syncing) {
        this.syncing = undefined;
        if (event.success) this.rebuild(event.data.messages);
        for (const request of this.held.splice(0)) this.event(request);
      }
      return;
    }
    // Said of a dialog shown or held, whether the screen is being read anew or not.
    if (event.type === DIALOG_CLOSED) return void this.dialogClosed(event.id);
    if (this.syncing) {
      // A dialog pi waits on is not in the messages (the server sends the open ones at an attach, as the read begins):
      // held, and shown once the read is answered, or pi would wait on it with nobody shown it.
      if (event.type === "extension_ui_request" && DIALOGS.has(event.method)) this.held.push(event);
      return;
    }
    this.event(event);
  }

  /** One of pi's events, drawn as pi's interactive mode draws it (interactive-mode.js handleEvent). */
  event(event) {
    switch (event.type) {
      case "agent_start":
        this.working = true;
        this.drawStatus();
        return;
      case "agent_end":
        this.working = false;
        if (this.streaming) this.chat.removeChild(this.streaming.component);
        this.streaming = undefined;
        this.tools.clear();
        this.drawStatus();
        this.refreshStats();
        return;
      case "queue_update": {
        this.pending.clear();
        for (const text of event.steering ?? []) this.pending.addChild(new T.Text(DIM(`Steering: ${text}`), 1, 0));
        for (const text of event.followUp ?? []) this.pending.addChild(new T.Text(DIM(`Follow-up: ${text}`), 1, 0));
        return this.ui.requestRender();
      }
      case "message_start":
        if (event.message.role === "assistant") {
          const message = { ...event.message, content: [...(event.message.content ?? [])] };
          const component = new P.AssistantMessageComponent(undefined, false, this.md);
          this.streaming = { message, component, before: this.last };
          this.last = message;
          this.chat.addChild(component);
          component.updateContent(drawable(message), true);
        } else this.addMessage(event.message);
        return this.ui.requestRender();
      case "message_update": {
        if (!this.streaming) {
          // Attached mid-message: drawn from here on.
          const component = new P.AssistantMessageComponent(undefined, false, this.md);
          this.streaming = { message: { role: "assistant", content: [] }, component, before: this.last };
          this.chat.addChild(component);
        }
        const { message, component } = this.streaming;
        applyAssistantEvent(message, event.assistantMessageEvent);
        component.updateContent(drawable(message), true);
        for (const part of message.content) {
          if (part?.type !== "toolCall" || !part.id) continue;
          const tool = this.tools.get(part.id);
          if (tool) tool.updateArgs(part.arguments);
          else this.tool(part.name, part.id, part.arguments);
        }
        return this.ui.requestRender();
      }
      case "message_end": {
        if (event.message.role !== "assistant") return;
        const before = this.streaming ? this.streaming.before : this.last;
        this.last = event.message;
        if (saidByTool(event.message, before)) {
          if (this.streaming) this.chat.removeChild(this.streaming.component);
          this.streaming = undefined;
          return this.ui.requestRender();
        }
        // An abort is said as pi's interactive mode says it, whatever the stream's own words for its end.
        const message = event.message.stopReason === "aborted" ? { ...event.message, errorMessage: "Operation aborted" } : event.message;
        if (this.streaming) this.streaming.component.updateContent(message, false);
        else this.chat.addChild(new P.AssistantMessageComponent(message, false, this.md));
        if (message.stopReason === "aborted" || message.stopReason === "error") {
          const text = message.stopReason === "aborted" ? "Operation aborted" : message.errorMessage || "Error";
          for (const tool of this.tools.values()) tool.updateResult({ content: [{ type: "text", text }], isError: true });
          this.tools.clear();
        } else {
          for (const part of message.content) if (part.type === "toolCall" && !this.tools.has(part.id)) this.tool(part.name, part.id, part.arguments);
          for (const tool of this.tools.values()) tool.setArgsComplete();
        }
        this.streaming = undefined;
        return this.ui.requestRender();
      }
      case "tool_execution_start":
        if (event.parentToolCallId) return;
        (this.tools.get(event.toolCallId) ?? this.tool(event.toolName, event.toolCallId, event.args)).markExecutionStarted();
        return this.ui.requestRender();
      case "tool_execution_update":
        (this.tools.get(event.toolCallId) ?? this.tool(event.toolName, event.toolCallId, event.args)).updateResult({ ...event.partialResult, isError: false }, true);
        return this.ui.requestRender();
      case "tool_execution_end": {
        const tool = this.tools.get(event.toolCallId) ?? this.tool(event.toolName, event.toolCallId, event.args);
        tool.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
        this.tools.delete(event.toolCallId);
        return this.ui.requestRender();
      }
      case "bash_execution_update":
        this.bashes.get(event.id)?.appendOutput(event.delta);
        return this.ui.requestRender();
      case "compaction_start":
        this.status.setText(DIM("Compacting the session's context."));
        return this.ui.requestRender();
      case "compaction_end":
        this.drawStatus();
        if (event.result) this.attached();
        else if (event.errorMessage) this.say(event.errorMessage, "error");
        return undefined;
      case "auto_retry_start":
        this.status.setText(YELLOW(`Retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`));
        return this.ui.requestRender();
      case "auto_retry_end":
        return this.drawStatus();
      case "thinking_level_changed":
        this.state.thinkingLevel = event.level;
        return this.drawFooter();
      case "session_info_changed":
        this.state.sessionName = event.name;
        return this.drawFooter();
      case "extension_ui_request":
        return this.extensionRequest(event);
      case "extension_error":
        return this.say(`Extension error: ${event.error}`, "error");
      default:
        return undefined;
    }
  }
}

/** The TUI on a pane's session at `url` (ws or wss, the attach route) with `token`, until the person leaves or `ended`
 *  resolves (the run's end). At the first attach alone, `open` "new" starts a new session before the screen is drawn,
 *  and "resume" opens pi's pick of an earlier one after; none draws the session as it is. `waitUp(say, signal)` waits until the session answers again (it wakes a parked pane), and
 *  throws when it never will; `say` hands it what to say meanwhile, and `signal` calls it off when the TUI ends.
 *  `watchRun(watcher)` hands `watcher` each read of the run (PiScreen.runRead: a pause for funds or at the cap), and
 *  `raiseCap(usd)` is /raise-cap's raise, and `consoleUrl` where its refusal for funds says to add them when it names no
 *  link of its own. Resolves `{ left }`, `{ ended }`, or `{ failed }`. */
export async function runPiTui({ url, token, runId, terminal = new T.ProcessTerminal(), waitUp, ended, open: first, watchRun, raiseCap, consoleUrl }) {
  let socket;
  let finished;
  const done = new Promise((resolve) => (finished = resolve));
  const waiting = new Map();
  const send = (command) => new Promise((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return reject(new Error("Not attached to the session."));
    const id = command.id ?? screen.id();
    waiting.set(id, { resolve, reject });
    socket.send(JSON.stringify({ ...command, id }));
  });
  const raw = (command) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(command));
  const screen = new PiScreen({ terminal, send, raw, runId, raiseCap, consoleUrl, quit: (why) => finished({ left: why }) });
  watchRun?.((run) => screen.runRead(run));
  let leaving = false;
  const off = new AbortController();
  /** The WebSocket still opening, if any: a leave closes it, so none opens after with nobody to close it. */
  let opening;

  /** One WebSocket to the session, or undefined when it was refused or went before it opened. */
  const open = () => new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    opening = ws;
    const settle = (value) => {
      if (opening === ws) opening = undefined;
      resolve(value);
    };
    ws.onopen = () => settle(ws);
    ws.onerror = () => settle(undefined);
    ws.onclose = () => settle(undefined);
  });
  const connect = async () => {
    for (let delay = 250; !leaving; delay = Math.min(delay * 2, 5_000)) {
      try {
        await waitUp((phase) => screen.setLink(phase), off.signal);
      } catch (error) {
        return finished({ failed: error });
      }
      if (leaving) return;
      const ws = await open();
      // A leave while it opened: closed here, never attached (the leave found no socket to close).
      if (leaving) return void ws?.close(1000);
      if (ws) return attach(ws);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  };
  const attach = (ws) => {
    socket = ws;
    ws.onmessage = (frame) => {
      let event;
      try {
        event = JSON.parse(typeof frame.data === "string" ? frame.data : Buffer.from(frame.data).toString("utf8"));
      } catch {
        return;
      }
      if (event.type === "response" && typeof event.id === "string") {
        const waiter = waiting.get(event.id);
        waiting.delete(event.id);
        screen.line(event);
        waiter?.resolve(event);
        return;
      }
      screen.line(event);
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = undefined;
      for (const waiter of waiting.values()) waiter.reject(new Error("The session's connection went before it answered."));
      waiting.clear();
      if (leaving) return;
      screen.detached("reconnecting");
      void connect();
    };
    ws.onerror = () => undefined;
    const opening = first;
    first = undefined;
    if (opening === "new") {
      // Drawn once pi has the new session (or said why not): an attach that went meanwhile draws on its next.
      const draw = () => socket === ws && screen.attached();
      return void send({ type: "new_session" }).then((answer) => (answer.success === false && screen.say(answer.error ?? "new_session failed", "error"), draw()), draw);
    }
    screen.attached();
    if (opening === "resume") screen.submit("/resume", false);
  };

  screen.start();
  const signals = ["SIGTERM", "SIGHUP"];
  const onSignal = () => finished({ left: "signal" });
  for (const signal of signals) process.on(signal, onSignal);
  void ended.then((status) => finished({ ended: status }));
  void connect();
  const result = await done;
  leaving = true;
  off.abort();
  for (const signal of signals) process.off(signal, onSignal);
  socket?.close();
  opening?.close(1000);
  await screen.stop();
  return result;
}
