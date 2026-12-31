// `agentrun pi`'s TUI: a regular pi run drawn on this machine with pi's own components (its editor, its messages, its
// tool calls and their renderers). The run's agent loop and its tools run in AgentRun. This is a client alone: it holds
// no model key, runs no tool and reads no file of this machine's. What the person types goes to the run's one door, as
// a console message does, over the run's attach WebSocket, and the run's conversation is drawn as it comes, in the
// attach frames: a `history` first, then each live `message`, and an `ack` for each thing this TUI sent.
//
// At each attach (the first, and each again after the connection went) the screen is drawn anew from the history the
// run sends first, and the live messages after it are drawn on top. A typed line enters the chat only when the run sends it
// back, as it sends a line from the console, MCP or another terminal: a separate preview shows what is
// still on its way. A history the run could not read is asked for again on a new connection (UNREAD_TRIES).
//
// A run paused with nothing to do leaves the TUI open and undialed: Enter wakes it (a message typed is sent once it is
// back), as a message from elsewhere does. Only that Enter's dial asks the server to wake it.
//
// Every frame is cut of its control characters as it is read (inert), before any part of it reaches a component: the
// conversation is the model's words and the tools' output, and a terminal runs the escape sequences it is written.
// pi's components (`P`) and its terminal UI (`T`), this package's own dependencies at the version of the pi the server
// runs (release-preflight.mjs launcherPins: one copy of each in an install).
import { setTimeout as sleep } from "node:timers/promises";
import * as P from "@earendil-works/pi-coding-agent";
import * as T from "@earendil-works/pi-tui";
import { personMessage, RUN_PAUSED, waitWords, wokenOf, WATCH_MS } from "./pane.mjs";
import { inert, inertPlain } from "./run-line.mjs";

/** The folder the run's tools work in (the sandbox's): paths are drawn relative to it. */
export const CWD = "/workspace";

/** The words for a command the run takes from no terminal (the hub's NOT_OFFERED), said here without asking the run. */
export const NOT_OFFERED = "agentrun: the run decides this itself. From this terminal you can send it messages, and stop it with Esc";
const TALK_CUT = "agentrun: older parts of this conversation are left out";
const TALK_UNREAD = "agentrun: the conversation before this question was not read";
const NOT_SENT = "agentrun: your message was not sent: the run asks you something first. It is back in the editor.";
const TAKEN_BACK = "Your message was not sent.";
const COMPLETED_NOTICE = "agentrun: the run has ended. Its conversation is kept; send a message to go on with it.";

/** A call can supply both forms. In a pending question the single string is already a summary of the list. */
function visibleQuestions(list, question) {
  const entries = [{ question }, ...(Array.isArray(list) ? list : [])];
  // As in the run's questionText, a plain question yields to a later copy with the same words.
  const later = new Set();
  const questions = [];
  for (const q of entries.reverse()) {
    const text = typeof q?.question === "string" && q.question.trim();
    if (!text) continue;
    const options = Array.isArray(q.options) ? q.options.filter((o) => typeof o?.label === "string" && o.label.trim()) : [];
    if (q.header || q.wants || options.length || !later.has(text)) questions.push({ question: text, options, multiSelect: q.multiSelect });
    later.add(text);
  }
  return questions.reverse();
}

function compactQuestion({ question, options }) {
  return question + (options.length ? ` [${options.map((o) => o.label).join(", ")}]` : "");
}

const oneLine = (text) => text.replace(/\s+/g, " ").trim();

/** Whether `shown`, a question as the run read says it, is `asked`: the run read cuts a long one ("..." or "…" at its
 *  end) and can hold it on one line. */
function sameQuestion(shown, asked) {
  const [a, b] = [oneLine(shown), oneLine(asked)];
  const stem = a.length >= 400 && /^(.+?)(?:…|\.\.\.)$/.exec(a)?.[1];
  return a === b || Boolean(stem && b.length > stem.length && b.startsWith(stem));
}

function questionNotice(question, questions) {
  const prefix = "agentrun: the run asks you:";
  const hint = "Your next message here is the answer.";
  if (question && !questions.some((q) => q.options.length)) return `${prefix} ${question} ${hint}`;
  const lines = questions.flatMap((q, i) => {
    const options = q.options;
    const number = questions.length > 1 ? `${i + 1}. ` : "";
    const many = options.length && q.multiSelect === true ? " (choose one or more)" : "";
    return [
      number + q.question + many,
      ...options.map(({ label, description }) => `  ${label}${typeof description === "string" && description ? ` — ${description}` : ""}`),
    ];
  });
  return `${prefix} ${lines.join("\n")}\n${hint}`;
}

/** What parks the TUI instead of dialing or ending: idle pause, a completed run, or a pending question. */
export function parkOf(answer) {
  if (answer?.idle_paused === true || answer?.status === "completed") {
    const text = typeof answer.result?.final_answer === "string" ? inert(answer.result.final_answer) : undefined;
    const parked = answer.idle_paused === true ? { park: "paused" } : { park: "completed", notice: COMPLETED_NOTICE };
    return text ? { ...parked, answer: text } : parked;
  }
  if (answer?.pending?.kind === "question") {
    const question = inert(String(answer.pending.question ?? "")).trim();
    const list = visibleQuestions(inert(answer.pending.questions));
    const questions = list.length ? list : visibleQuestions([], question);
    return { park: "question", id: answer.pending.asked_at ?? question, at: answer.pending.asked_at, questions, notice: questionNotice(question, questions) };
  }
  return undefined;
}
/** The words for one that would open, fork, name or export a conversation (the hub's NEW_RUN): a run is one conversation. */
export const NEW_RUN = "agentrun: a new conversation is a new run: start one with agentrun pi";
/** pi's built-in commands on a conversation of its own (pi 1.12.0's slash commands), refused in NEW_RUN's words as the hub
 *  refuses their RPC commands. */
const NEW_RUN_COMMANDS = new Set(["new", "resume", "tree", "fork", "clone", "import", "name", "export", "share"]);
/** pi's other built-in commands, and the pane TUI's /raise-cap: the run decides each itself (NOT_OFFERED). */
const RUN_DECIDES = new Set(["model", "thinking", "compact", "settings", "scoped-models", "login", "logout", "reload", "trust", "bug", "raise-cap"]);

/** The close codes after which the TUI dials the run again (the connection lost, the server going away or restarting),
 *  as Claude's shim does. Any other close (the run's end, a refusal) is final. */
export const REDIAL = new Set([1001, 1005, 1006, 1011, 1012, 1013, 1014]);
/** The longest wait between dials while the run's attach closes before it sends a history. */
const REDIAL_MAX_MS = 5_000;
/** The dials in a row for a history the run could not read, how long such a connection stays open for the answers to what
 *  was sent on it, and how it ends then: let go by the TUI, and dialed again as a lost one is (REDIAL). */
const UNREAD_TRIES = 3;
const UNREAD_ACK_MS = 5_000;
const UNREAD_CLOSE = { code: 1012, reason: "" };
/** How long a kept stop waits for the run's answer before it is given up. */
const STOP_CHECK_MS = 5_000;
/** What a message still waiting on the run's answer gets when the connection goes. */
const LOST = "agentrun: the connection to the run was lost before it answered; it may still have taken this message, so look for its reply before sending it again";
const HAS_IT = "agentrun: the run has your message.";
/** The footer of a run paused with nothing to do. */
const PAUSED_LINK = "paused, press Enter to wake it";

const DIM = (text) => `\x1b[2m${text}\x1b[22m`;
const RED = (text) => `\x1b[31m${text}\x1b[39m`;
const YELLOW = (text) => `\x1b[33m${text}\x1b[39m`;

export { inert, inertPlain };

/** The keys of pi's interactive mode this TUI has, on pi's default keys. */
const APP_KEYS = {
  "app.interrupt": { defaultKeys: "escape", description: "Stop the turn or a waiting message when the list is closed" },
  "app.clear": { defaultKeys: "ctrl+c", description: "Clear the editor (twice: leave)" },
  "app.exit": { defaultKeys: "ctrl+d", description: "Leave with the editor empty and keep the run going" },
  "app.tools.expand": { defaultKeys: "ctrl+o", description: "Show tools' whole output" },
  "app.message.followUp": { defaultKeys: "alt+enter", description: "Queue a message for after the turn" },
};

const COMMANDS = [
  { name: "help", description: "Show how to use this terminal" },
  { name: "hotkeys", description: "List keyboard shortcuts" },
  { name: "copy", description: "Copy the last answer to the local clipboard" },
  { name: "session", description: "Show the run, model and command to reattach" },
  { name: "quit", description: "Leave the terminal and keep the run going" },
];

// Pi's combined provider also searches local files and fuzzy-matches names. Only ask it about a
// command prefix on its own, so a path or an unrelated prompt name goes to the run unchanged.
const commandPrefix = (text) => text.startsWith("/") && COMMANDS.some(({ name }) => name.startsWith(text.slice(1)));
class CommandCompletion extends T.CombinedAutocompleteProvider {
  async getSuggestions(lines, line, column, options) {
    if (options.force || lines.length !== 1 || column !== lines[0].length) return null;
    if (!commandPrefix(lines[0])) return null;
    return super.getSuggestions(lines, line, column, options);
  }
}

const HELP = [
  "Type / to list commands. Tab completes a command, Enter runs it and Esc closes the list.",
  "Enter sends a message to the run; while it works, Enter steers its turn and Alt+Enter queues a message for after it.",
  "!command runs in the run's sandbox. Its output goes to the model and the timeline. This terminal cannot hide !! commands from the model.",
  "Esc stops the turn. With no turn it stops a waiting message, then the latest running command.",
  "Ctrl+O shows the full output kept for a command or tool. Ctrl+D or /quit leaves, and the run goes on.",
  "The run decides its model, thinking and context itself, and a new conversation is a new run: agentrun pi.",
].join("\n");

/** A tool result's content as a person reads it. pi ends one with its own notes (a call that was stopped, an output cut
 *  short) as a last text part, in the tags its model reads: `<harness>`, one `[severity] words` line each, `</harness>`.
 *  That part alone becomes its words; a tool's own output, tags in it or not, stays as it is. So does the only part of
 *  a call that worked: it is the tool's output (a file that holds just such lines). */
export function plainNotes(content, isError) {
  const last = Array.isArray(content) && (isError || content.length > 1) ? content.at(-1) : undefined;
  const notes = last?.type === "text" && typeof last.text === "string" ? /^<harness>\n(\[(?:error|warn(?:ing)?|info)\](?=\s)[^]*)\n<\/harness>$/.exec(last.text)?.[1] : undefined;
  if (notes === undefined) return content;
  const text = notes.replace(/^\[(?:error|warn(?:ing)?|info)\](?: |$)/gm, "");
  return [...content.slice(0, -1), { ...last, text }];
}

/** What a submitted line asks: `{ send }` a command for the run (`prompt`, `steer` while it works, `follow_up` with
 *  Alt+Enter), `{ shell }` a sandbox command, `{ local }` this TUI's own, `{ refused }` the words for a command the run takes from no
 *  terminal, or undefined for nothing. A slash command of no one's here goes as typed, text for the model (a path, a
 *  prompt's name). */
export function commandFor(text, { working = false, followUp = false } = {}) {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("!!")) return { refused: "This terminal cannot hide a command or its output from the model." };
  if (trimmed.startsWith("!")) {
    const shell = trimmed.slice(1).trim();
    return shell ? { shell } : { refused: "Type a command after ! to run it in the sandbox." };
  }
  const name = /^\/([^\s/]+)(?:\s|$)/.exec(trimmed)?.[1];
  // This terminal's own commands take no words: a line with more on it is a message.
  const alone = trimmed === `/${name}`;
  if (alone && name === "exit") return { local: "quit" };
  if (alone && COMMANDS.some((command) => command.name === name)) return { local: name };
  if (name === "changelog") return { refused: "agentrun pi does not show Pi's changelog." };
  if (NEW_RUN_COMMANDS.has(name)) return { refused: NEW_RUN };
  if (RUN_DECIDES.has(name)) return { refused: NOT_OFFERED };
  return { send: { type: followUp ? "follow_up" : working ? "steer" : "prompt", message: trimmed } };
}

/** The footer's line at `width` columns: its parts two spaces apart, on one line at any width. Parts with a `drop` rank
 *  go first when the line is too wide, lowest rank first (the folder, always /workspace), and what still doesn't fit
 *  is cut. The model and the link state stay longest. */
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
    const elapsed = T.truncateToWidth(this.elapsed ?? "", width - 2, "");
    const room = width - 2 - T.visibleWidth(elapsed);
    const line = room > 0 ? footerLine(this.parts, room) : "";
    return [` ${DIM(line + (elapsed ? YELLOW(elapsed) : ""))}`];
  }
  invalidate() {}
}

const originNotice = (message) => {
  if (message.origin === "trigger") return "agentrun: this came in through a trigger:";
  if (message.origin === "server") return "agentrun: the server wrote this:";
};

const userText = (message) => (typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""));

/** A tool result's text, its text parts joined. */
const resultText = (result) => (result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");

/** A web tool's answer as AgentRun's web tools write it: a line of JSON, then lines for the model (a provider that gave
 *  no page, where this part is in the page, the line asking for citations). Undefined for any other text (an error the
 *  call itself answered). */
function webAnswer(text) {
  const [head, ...rest] = text.split("\n");
  try {
    // The JSON's own escapes (\u001b, \u0007) are control characters once parsed: cut again, as a frame is.
    const json = inert(JSON.parse(head));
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

/** AgentRun's web_fetch, drawn as a person reads it (its answer is JSON for the model, hundreds of links among it): the
 *  URL; then the page's title, status and length, the start of its text, where this part is in the page and the offset
 *  that reads on, its links counted; expanded, its whole text and every link. */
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

/** AgentRun's web_search: the objective; then the results' titles and URLs; expanded, their snippets. */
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

const EDIT_DIFF_LINES = 40;
const EDIT_DIFF_INPUT_LINES = 1000;
const EDIT_PAIR_KEYS = [["oldText", "newText"], ["old_string", "new_string"], ["old_text", "new_text"]];

function editPair(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  for (const [oldKey, newKey] of EDIT_PAIR_KEYS) {
    if (typeof entry[oldKey] === "string" && typeof entry[newKey] === "string") {
      return { oldText: entry[oldKey], newText: entry[newKey] };
    }
  }
  return undefined;
}

function editPairs(args) {
  if (!args || typeof args !== "object") return [];
  let list = args.edits === undefined ? [] : args.edits;
  if (typeof list === "string") {
    try {
      list = inert(JSON.parse(list));
    } catch {
      return [];
    }
  }
  // Pi accepts one object as a list of one and applies a top-level pair last.
  const pairs = (Array.isArray(list) ? list : [list]).map(editPair);
  const last = editPair(args);
  if (last) pairs.push(last);
  return pairs.every(Boolean) ? pairs : [];
}

function replacementLines(text) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The call gives no file positions. Let pi colour the lines without numbers, expanding tabs before pi can mistake
 *  them for padding in the number column. Count all replacements and their separators against one preview limit. */
function editArgsDiff(args, expanded) {
  const lines = [];
  let total = 0;
  const append = (rows, prefix = "") => {
    const count = expanded ? rows.length : Math.min(rows.length, EDIT_DIFF_LINES - lines.length);
    for (let i = 0; i < count; i++) lines.push(prefix + rows[i].replaceAll("\t", "   "));
    total += rows.length;
  };

  // Diffing unrelated blocks takes quadratic time on every redraw. Count both sides of the whole call
  // before diffing any pair so a batch of smaller replacements cannot exceed the 1,000-line limit.
  const replacements = editPairs(args).map(({ oldText, newText }) => {
    const before = oldText.replace(/\r\n?/g, "\n");
    const after = newText.replace(/\r\n?/g, "\n");
    return { before, after, removed: replacementLines(before), added: replacementLines(after) };
  });
  const inputLines = replacements.reduce((sum, pair) => sum + pair.removed.length + pair.added.length, 0);
  for (const { before, after, removed, added } of replacements) {
    if (before === after) continue;
    if (inputLines > EDIT_DIFF_INPUT_LINES) {
      if (total) append([""]);
      append(removed, "- ");
      append(added, "+ ");
    } else {
      // A replacement can end mid-line: end the side that does, so a shared last line stays context; when the old text
      // ends mid-line, the rest of the file follows both sides at the same place, so both get the break and a trailing
      // break in the new text still shows as an empty line. Where only the line breaks at the end differ they are the
      // whole change, so each one shows as an empty line.
      const sides = [before, after];
      const breaksOnly = sides.map((text) => text.replace(/\n+$/, "")).every((text, _, [first]) => text === first);
      const [was, now] = sides.map((text) => breaksOnly || (text && (!text.endsWith("\n") || (before && !before.endsWith("\n")))) ? `${text}\n` : text);
      const { diff } = P.generateDiffString(was, now);
      if (!diff) continue;
      if (total) append([""]);
      append(diff.split("\n").map((line) => line.replace(/^([+-\s])\s*\d*\s/, "$1 ")));
    }
  }
  if (total > lines.length) lines.push(`... ${total - lines.length} more lines`);
  return lines.join("\n") || undefined;
}

/** The tools drawn here as pi's own are: pi's read, write, edit, bash and grep (AgentRun's are pi's, by the same names),
 *  and AgentRun's web tools. The edit tool's call is drawn without its preview, which reads the file on this machine:
 *  the file is in the run's sandbox. When an edit succeeds without `details.diff`, its change is drawn from the call's
 *  own arguments. AgentRun's grep caps its matches with `maxMatches`, which pi's renderer reads as `limit`. Any other
 *  tool is drawn as pi draws a tool it has no renderer for: its name, arguments and text. */
function toolDefinitions() {
  const edit = P.createEditToolDefinition(CWD);
  const grep = P.createGrepToolDefinition(CWD);
  return new Map([
    ["read", P.createReadToolDefinition(CWD)],
    ["write", P.createWriteToolDefinition(CWD)],
    ["edit", {
      ...edit,
      renderCall: (args, theme, context) => edit.renderCall(args, theme, { ...context, argsComplete: false }),
      renderResult: (result, options, theme, context) => {
        const diff = !context.isError && !options?.isPartial && !result?.details?.diff ? editArgsDiff(context.args, options?.expanded) : undefined;
        return edit.renderResult(diff ? { ...result, details: { ...result?.details, diff } } : result, options, theme, context);
      },
    }],
    ["bash", P.createBashToolDefinition(CWD)],
    ["grep", { ...grep, renderCall: (args, theme, context) => grep.renderCall({ ...args, limit: args?.limit ?? args?.maxMatches }, theme, context) }],
    ["web_fetch", webFetch],
    ["web_search", webSearch],
  ]);
}

let themed = false;

/** One dim line at any width. */
class DimLine {
  constructor(text) { this.text = text; }
  render(width) { return [` ${DIM(T.truncateToWidth(this.text, Math.max(1, width - 2)))}`]; }
  invalidate() {}
}

/** Keep a plain question in the chat until a notice takes its place. Successful results repeat the call.
 *  A terminal joining mid-call can get just the end, with the question in the result alone. */
class QuestionLine extends T.Text {
  constructor(questions) {
    super("", 1, 0);
    this.questions = questions;
    this.compact();
  }

  compact() {
    const text = this.questions.map(compactQuestion).join("\n");
    this.setText([text && DIM(inert(text)), this.error].filter(Boolean).join("\n"));
  }

  fold(words) {
    if (this.error) return;
    this.questions = this.questions.filter((q) => !words.has(oneLine(q.question)) && !words.has(oneLine(compactQuestion(q))));
    this.compact();
  }

  updateResult(result) {
    if (result.isError) {
      this.error = RED(inert(`ask_person: ${resultText(result)}`));
      this.compact();
    } else if (!this.questions.length) {
      const question = /^Asked the person: (.+?)\.? Waiting for their answer\.$/s.exec(resultText(result))?.[1];
      const list = visibleQuestions(result.details?.questions);
      this.questions = list.length ? list : visibleQuestions([], result.details?.question ?? question);
      this.compact();
    }
  }
}

/** A message's text as a timeline cuts it (at 2,000 characters, ending "..."): not the words the person sent. */
const cutShort = (text) => text.length >= 1_999 && text.endsWith("...");

/** The screen: pi's components laid out as pi's interactive mode lays them out (the chat, queued messages, a status
 *  line, the editor, the footer), fed by `frame` with each frame of the run's after it is made inert. `send` sends a
 *  command to the run and resolves with its ack; `quit` leaves. */
export class PiScreen {
  constructor({ terminal, send, quit, runId, back = `agentrun pi --run ${runId}`, wake, post, copyToClipboard = P.copyToClipboard }) {
    if (!themed) {
      P.initTheme(undefined, false);
      themed = true;
    }
    this.runId = runId;
    this.back = back;
    this.copyToClipboard = copyToClipboard;
    this.send = send;
    this.quit = quit;
    this.wake = wake;
    this.post = post;
    /** The message typed while attaching, waking, or reconnecting, sent once the run is back. */
    this.queued = undefined;
    /** How many background commands the run has, as it last said. */
    this.background = 0;
    this.keys = new T.KeybindingsManager({ ...T.TUI_KEYBINDINGS, ...APP_KEYS });
    T.setKeybindings(this.keys);
    // No OSC 8 hyperlinks: a link's target is the model's, and a terminal that draws them hides it behind the text
    // (`[https://docs](vscode://...)`), one click from a handler of this machine's. Off, pi draws a link's target beside
    // its text whenever they differ, and a tool's path as text, never as a file:// link.
    T.setCapabilityOverrides({ hyperlinks: false });
    this.ui = new T.TuiMainScreen(terminal);
    this.md = P.getMarkdownTheme();
    this.definitions = toolDefinitions();
    this.chat = new T.Container();
    this.pending = new T.Container();
    this.previews = new T.Container();
    this.stopNotice = new T.Container();
    this.status = new T.Text("", 1, 0);
    this.footer = new Footer();
    this.editor = new P.CustomEditor(this.ui, { borderColor: DIM, selectList: P.getSelectListTheme() }, this.keys, { paddingX: 1 });
    const completion = new CommandCompletion(COMMANDS, CWD);
    this.editor.setAutocompleteProvider(completion);
    // pi refreshes the list after the input it came with: an Enter or Tab in that same input would take the entry marked for
    // the text before. Such a one closes the list first, and takes what the refreshed one would have marked.
    let typing = false;
    this.editor.onChange = () => {
      typing = true;
      setImmediate(() => (typing = false));
    };
    const input = this.editor.handleInput.bind(this.editor);
    this.editor.handleInput = (data) => {
      const tab = this.keys.matches(data, "tui.input.tab");
      if (typing && (tab || this.keys.matches(data, "tui.select.confirm"))) {
        const text = this.editor.getText();
        if (this.editor.isShowingAutocomplete()) this.editor.setAutocompleteProvider(completion);
        if (commandPrefix(text)) {
          const { name } = COMMANDS.find((command) => command.name.startsWith(text.slice(1)));
          this.editor.setText(`/${name}${tab ? " " : ""}`);
          if (tab) return;
        }
      }
      input(data);
    };
    for (const part of [new T.Text(DIM(`pi on AgentRun, run ${inertPlain(runId)}: its agent loop and its tools run in AgentRun. Type / for commands.`), 1, 0), new T.Spacer(1), this.chat, this.previews, this.pending, this.stopNotice, this.status, this.editor, this.footer]) this.ui.addChild(part);

    /** The conversation's model, as the history named it. */
    this.model = undefined;
    this.link = "attaching";
    /** Whether this connection's history is drawn: until it is, a live message is dropped and nothing typed is sent. */
    this.synced = false;
    /** Whether a history was ever drawn. */
    this.attached = false;
    this.working = false;
    this.expanded = false;
    this.shells = new Map();
    this.drawnShells = new Set();
    this.shellCounts = new Map();
    this.lostShells = [];
    this.park = undefined;
    this.parkId = undefined;
    this.blocked = false;
    /** The message whose POST is out, and the last answer drawn. */
    this.sending = undefined;
    this.lastAnswer = "";
    /** What /copy copies: apart from lastAnswer, which says what a pause need not draw again. */
    this.copyable = "";
    /** A message whose answer was lost (`outgoing`), until it is seen or another is sent; and how often each of the person's
     *  messages is drawn. */
    this.lost = undefined;
    this.mine = new Map();
    /** The messages sent on the socket: `before`, how often its words were drawn when it was sent (Infinity until a
     *  history is read, if the last one could not be); `ahead`, how many with the same words were still out then, less
     *  those refused since; `lost`, the warning said when its answer went with the connection. */
    this.out = [];
    /** The last history could not be read, so `mine` does not count the earlier messages. */
    this.unread = false;
    /** The messages sent here whose turn has not been seen to begin, in order; `stopped` once an Esc
     *  was sent for one, `drawn` once the run sent one back. */
    this.unbegun = [];
    /** An abort waiting for an ack or a new history, and whether this working turn was already stopped. */
    this.stopRequest = undefined;
    this.stopped = false;
    this.lastUser = undefined;
    /** The tool calls drawn that have no result yet, by call id. */
    this.tools = new Map();
    /** Calls since the last answer, including ones whose results arrived before the run read. */
    this.asks = [];
    /** The errors said since the last history was drawn, said again under the next. */
    this.held = [];
    this.lastClear = 0;
    /** What the person typed here, oldest first: newer for the up arrow than any history's messages. */
    this.typed = [];
    /** A question waits to be shown below the conversation (runPiTui): nothing typed before it is sent. */
    this.asking = false;
    /** The chat's line that says a waiting message goes in later, and whether a history gave that message back for a
     *  question about to be shown. */
    this.promise = [];
    this.gaveBack = false;
    /** Esc took a waiting message back while no history was drawn: the next one, which clears the chat, says so again. */
    this.takenBack = false;
    /** Whether the conversation was drawn from the run's timeline. */
    this.talked = false;
    this.n = 0;
    this.tag = crypto.randomUUID().slice(0, 8);

    this.editor.onSubmit = (text) => this.submit(text, false);
    this.editor.onAction("app.message.followUp", () => {
      const text = this.editor.getExpandedText();
      this.editor.setText("");
      this.submit(text, true);
    });
    this.editor.onEscape = () => {
      // Each Esc stops one thing. A message whose turn has not begun is stopped too, also while the stopped turn before it
      // still winds down: the run keeps the stop for it. One the turn has read already was stopped with it.
      const turn = this.working && !this.stopped;
      const next = turn ? undefined : this.unbegun.find((one) => !one.stopped && !(this.working && one.drawn));
      if (!turn && !next && this.synced && !this.stopRequest?.kept) {
        const shell = [...this.shells.values()].findLast((one) => !one.stopped);
        if (shell) {
          shell.stopped = true;
          void this.send({ type: "abort_shell", id: shell.id }).then(({ error, disconnected }) => {
            if (disconnected) return;
            if (error) shell.stopped = false, this.refusal(error, "abort_shell");
          });
          return;
        }
      }
      // With neither left to stop, the Esc is the waiting message's.
      if (this.stopRequest?.kept || (turn ? this.stopRequest : !next)) return this.takeBack();
      const text = next?.text ?? this.lastUser;
      // Keep the target across history(), which replaces both mine and unbegun.
      const copies = (this.mine.get(text) ?? 0) + (next && !next.drawn ? 1 : 0);
      this.stopRequest = { text, copies, next };
      if (next) next.stopped = true;
      if (this.synced) this.sendStop();
      else this.keepStop();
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
    this.ui.setFocus(this.editor);
    this.drawFooter();
  }

  start() {
    this.ui.start();
  }

  /** Stops the screen, as pi's own quit does: the keyboard protocol off first and the key events still on their way read
   *  and dropped (up to 1 s), so a leave's own key release (Ctrl+D's `CSI 100;5:3u`) never reaches the shell after. */
  async stop() {
    this.clearShells("The terminal closed before the result came.");
    this.ui.requestRender(); // Drawn while the input drains: a stopped screen draws nothing more.
    await this.ui.terminal.drainInput?.(1000);
    this.ui.stop();
  }

  /** A line typed here, kept for the up arrow. */
  remember(text) {
    this.typed.push(text.trim());
    this.editor.addToHistory?.(text.trim());
  }

  /** The person's messages of a conversation just drawn, oldest first, put where the up arrow reads them, as pi's
   *  interactive mode does for a session it opens. The editor moves one it holds already to the front, so none stands
   *  twice; what was typed here and is not among them stays newer than all of them. */
  recall(messages) {
    const texts = messages.map((text) => text.trim()).filter(Boolean);
    const had = new Set(texts);
    for (const text of [...texts, ...this.typed.filter((one) => !had.has(one))]) this.editor.addToHistory?.(text);
  }

  /** The conversation of a run with no session, from its timeline (`talk`: `{ rows, cut }`, undefined when it could not
   *  be read): the person's messages, the model's answers and one line per tool call. The next history replaces it. */
  drawTalk(talk) {
    this.talked = true;
    if (!talk) return this.say(TALK_UNREAD);
    if (talk.cut) this.say(TALK_CUT);
    const said = [];
    for (const row of talk.rows) {
      try {
        const one = inert(row);
        // A sub-agent's rows, and a call a tool made inside its own, are no line of the conversation's.
        if (one.agent_label || one.parent_tool_use_id) continue;
        const text = typeof one.text === "string" ? one.text : "";
        if (personMessage(one)) {
          this.addMessage({ role: "user", content: text });
          if (!cutShort(row.text)) said.push(text);
        } else if ((one.kind === "text_block" || one.kind === "final_answer") && text.trim()) {
          this.addMessage({ role: "assistant", content: [{ type: "text", text }] });
        } else if (one.kind === "tool_use" && one.tool_name === "ask_person") {
          const questions = visibleQuestions(one.questions);
          const question = one.summary?.replace(/^Asked you: /, "");
          this.addQuestion(questions.length ? questions : visibleQuestions([], question || one.tool_name));
        } else if (one.kind === "tool_use") {
          this.chat.addChild(new DimLine(inertPlain(one.summary || one.tool_name || "tool").replace(/\s+/g, " ")));
        }
      } catch {
        // A row pi's components cannot draw is left out, as a history's message is.
      }
    }
    this.recall(said);
    this.ui.requestRender();
  }

  /** An ack of this TUI's alone (1 to 64 of `[A-Za-z0-9_-]`): the run answers each client's on that client's socket. */
  id() {
    return `tui-${this.tag}-${++this.n}`;
  }

  refusal(error, type) {
    this.say(typeof error.message === "string" && error.message ? error.message : `agentrun: the run refused ${type}`, "error");
  }

  keepStop() {
    this.stopRequest.kept = true;
    this.stopNotice.clear();
    this.stopNotice.addChild(new DimLine("The stop is sent once the run is back."));
    this.ui.requestRender();
  }

  sendStop() {
    const request = this.stopRequest;
    request.kept = false;
    if (this.working) this.stopped = true;
    this.send({ type: "abort" }).then((answer) => {
      // An Esc after this one has a request of its own: only the last is kept over a cut.
      const last = this.stopRequest === request;
      if (answer.disconnected) {
        if (!last) return;
        if (answer.lostAck) request.lostAck = true;
        return this.keepStop();
      }
      if (last) this.stopRequest = undefined;
      if (answer.error) {
        // A message's refused stop says nothing of the turn before it, which can still wind down.
        if (!request.next || request.next.drawn) this.stopped = false;
        if (request.next) request.next.stopped = false;
        this.refusal(answer.error, "abort");
      }
    });
  }

  retireStop(line) {
    this.stopNotice.clear();
    this.stopRequest = undefined;
    this.say(line);
  }

  /** A kept stop once a history is drawn, before any message waiting for this connection. That history alone does not say
   *  which turn runs now: what the run sent while it was read follows right behind it, with nothing to mark its end. So
   *  the run is asked something it does not offer: it refuses every such command by its ack, after all it sent before. */
  async replayStop(unread) {
    const request = this.stopRequest;
    request.settled = false;
    const answer = await Promise.race([this.send({ type: "get_state" }), sleep(STOP_CHECK_MS, { late: true }, { ref: false })]);
    // The connection went, or a history on it was not read: the next one asks anew. Or it was decided meanwhile: a park
    // (pause), a second history's answer.
    if (answer.disconnected || !this.synced || this.stopRequest !== request || !request.kept) return;
    this.decideStop(request, unread || answer.late === true);
    this.sendQueued();
  }

  /** `unsure`: what the run does now was not read. */
  decideStop(request, unsure) {
    const copies = this.mine.get(request.text) ?? 0;
    if (!unsure && !this.working) {
      // An earlier copy of the same words can already have an answer.
      if (request.next && copies < request.copies) return this.retireStop("The stop was not sent. If your message starts, press Esc again.");
      return this.retireStop("The turn had already ended.");
    }
    // A later user message can also be a steer in the still-open turn.
    if (unsure || request.settled || request.copies !== 1 || !request.text || copies !== 1 || this.lastUser !== request.text) {
      return this.retireStop("The run may have gone on to another turn. Press Esc again to stop it.");
    }
    this.stopNotice.clear();
    this.ui.requestRender();
    this.sendStop();
  }

  /** A line of the TUI's own in the chat. An error said while no history is drawn (a message the lost connection may
   *  have taken) is said again once one is: the history clears the chat. */
  say(said, kind = "info", cut = inertPlain) {
    // Cut as a name or refusal is: the words may be the dial's (an error it threw, a phase), not this file's own.
    const text = cut(String(said));
    if (kind === "error" && !this.synced) this.held.push(text);
    this.chat.addChild(new T.Spacer(1));
    this.chat.addChild(new T.Text(kind === "error" ? RED(text) : kind === "warning" ? YELLOW(text) : DIM(text), 1, 0));
    this.ui.requestRender();
  }

  /** A line saying a waiting message goes in later, taken back if a question keeps the message here (pause). */
  promised(line) {
    this.takenBack = false;
    this.say(line);
    this.promise = this.chat.children.slice(-2);
  }

  /** The message that waits for this connection is not sent: its words go back to the editor, and its line goes. */
  takeBack() {
    if (!this.queued) return;
    const { text } = this.queued;
    this.queued = undefined;
    for (const line of this.promise) this.chat.removeChild(line);
    this.restore(text);
    this.say(TAKEN_BACK);
    this.takenBack = !this.synced;
  }

  /** Why a message sent by POST did not go in, or is not known to have. */
  notSent(said, kind = "error") { this.say(said, kind), (this.saidOf = inertPlain(String(said))); }

  get asleep() { return this.park !== undefined; }
  /** A message is kept for the server's wait, said in `line`, until it is sent once more (no `line`). `lost`: an earlier
   *  send of it got no answer, so the run may have it. */
  keep(line, lost) { this.kept = line === undefined ? undefined : lost ? "unsure" : "unsent"; if (line) this.say(line, "warning"); }
  restore(text) { if (text) this.editor.setText([text, this.editor.getExpandedText()].filter(Boolean).join("\n")), this.ui.requestRender(); }

  /** A refused message's words go back above what was typed meanwhile, and below those refused just before it. */
  giveBack(text) {
    const now = this.editor.getExpandedText();
    const above = this.refused && (now === this.refused || now.startsWith(`${this.refused}\n`)) ? this.refused : "";
    this.refused = above ? `${above}\n${text}` : text;
    this.editor.setText(above ? this.refused + now.slice(above.length) : [text, now].filter(Boolean).join("\n"));
    this.ui.requestRender();
  }

  /** What a POST sends. The words of a message whose answer was lost go again as they went, under its key, so they are
   *  still one message. */
  outgoing(raw, { mode, id, at } = {}) {
    const text = raw.trim();
    const { key, asked, had } = this.lost?.text === text ? this.lost : { asked: at, had: this.attached ? this.mine.get(text) ?? 0 : Infinity };
    // What was said of the last one is over: it is not said again under the next history.
    this.held = this.held.filter((line) => line !== this.saidOf);
    this.lost = undefined;
    // Sent again by POST: an arrival of these words no longer answers the warning.
    this.out = this.out.filter((one) => !(one.lost && one.text === text));
    this.sending = text;
    this.takenBack = false;
    return { text, raw, key, asked, had, park: mode, id, at };
  }

  /** The lost message sent again while attached: the socket takes no key, so by POST. */
  async again(raw) {
    const send = this.outgoing(raw);
    const why = await this.post(send);
    if (this.sending === send.text) this.sending = undefined;
    if (!why) return;
    this.restore(raw);
    this.notSent(why.say);
    if (why.lost) this.lost = send;
    this.seen();
  }

  /** The lost message is drawn, once more than before it was sent: its words leave the editor, and are new from here on. */
  seen() {
    for (const one of this.out.filter((one) => one.lost && this.holds(one))) {
      this.out.splice(this.out.indexOf(one), 1);
      const at = this.held.indexOf(one.lost);
      if (at >= 0) this.held.splice(at, 1);
      this.say(HAS_IT);
    }
    if (!this.lost || (this.mine.get(this.lost.text) ?? 0) <= this.lost.had) return;
    const { text } = this.lost;
    this.lost = undefined;
    this.held = this.held.filter((line) => line !== this.saidOf);
    if (this.queued?.text.trim() === text) this.queued = undefined;
    if (this.editor.getExpandedText().trim() === text) this.editor.setText("");
    this.say(HAS_IT);
  }

  /** Whether the conversation drawn holds this message of `out`. */
  holds({ text, before, ahead }) {
    return (this.mine.get(text) ?? 0) > before + ahead;
  }

  /** The link's state: attaching, attached, reconnecting (the run away), or a phase the dial says. */
  setLink(link, { blocked = false, sent = false, elapsed = "" } = {}) {
    this.footer.elapsed = inertPlain(elapsed);
    this.blocked = blocked;
    // Taken: drawn here, as a turn over before the terminal is back sends no history, and its answer is drawn even when
    // it reads as the last one did.
    if (sent && this.sending) this.addMessage({ role: "user", content: this.sending }), (this.sending = undefined), (this.lastAnswer = "");
    if (blocked && this.queued) this.restore(this.queued.text), (this.queued = undefined);
    this.link = inertPlain(link);
    this.drawFooter();
  }

  drawFooter() {
    const link = this.link === "attached" ? "" : YELLOW(this.link);
    const background = this.background ? `${this.background} background command${this.background === 1 ? "" : "s"}` : "";
    this.footer.parts = [{ text: CWD, drop: 1 }, { text: this.model ?? "", drop: this.footer.elapsed ? 3 : undefined }, { text: background, drop: 2 }, { text: link }];
    this.ui.requestRender();
  }

  drawStatus() {
    this.status.setText(this.working ? DIM("Working. Esc stops the turn; Enter steers it.") : "");
    this.ui.requestRender();
  }

  /** The history could not be read and the run is dialed again: the screen stays as it is, and nothing typed is sent
   *  until the next one. */
  readAgain() {
    this.synced = false;
    this.setLink(this.attached || this.talked ? "reconnecting" : "attaching");
  }

  /** The connection went: the editor stays, and nothing is sent until the next history is drawn. */
  detached(why) {
    this.clearShells();
    this.synced = false;
    this.previews.clear();
    this.setLink(why);
  }

  /** The run paused, completed, or asks a question: the chat stays, and a queued message goes back or goes on. */
  pause(mode = "paused", { id = mode, at, notice, answer, questions } = {}) {
    this.previews.clear();
    if (this.stopRequest) this.retireStop(mode === "question" ? "The stop was not sent: the run waits for your answer." : "The turn had already ended.");
    const same = this.parkId === id;
    if (!same && this.waitingQuestion) this.finishQuestion();
    const reply = answer?.trim();
    if (reply && reply !== this.lastAnswer) {
      // A local send leaves the park before dialing. Still parked, we missed a whole turn between reads.
      if (this.park?.mode === "completed" || this.park?.mode === "paused") this.say("agentrun: the run went on meanwhile and answered:");
      this.addMessage({ role: "assistant", content: [{ type: "text", text: reply }] });
    } else this.clearStreaming(false);
    if (mode === "completed" && this.queued) {
      const queued = this.queued;
      this.queued = undefined;
      this.parkId = id;
      if (notice) this.say(notice);
      return queued;
    }
    this.park = { mode, id, at };
    this.parkId = id;
    this.working = false;
    this.sending = undefined;
    this.unbegun = [];
    this.pending.clear();
    const unsent = mode === "question" && (this.queued !== undefined || this.gaveBack);
    this.gaveBack = false;
    if (this.queued) this.restore(this.queued.text);
    this.queued = undefined;
    this.background = 0;
    this.detached(mode === "paused" ? PAUSED_LINK : mode === "completed" ? "ended, send a message to continue" : "waiting for your answer");
    // A question is the run's own words: its joiners stay, as in a message.
    if (!same && notice && questions) {
      // The run read and the attach frames arrive independently. Only fold calls covered by this notice, and where it cut a
      // question short, the person reads the call's own words of it.
      const asked = this.asks.filter((line) => !line.error).flatMap((line) => line.questions.map((q) => q.question));
      const words = new Set();
      const whole = (text) => {
        const one = asked.find((q) => sameQuestion(text, q)) ?? text;
        words.add(oneLine(one));
        return one;
      };
      const shown = questions.map((q) => {
        words.add(oneLine(compactQuestion(q)));
        const one = whole(q.question);
        return { ...q, question: one === q.question ? q.question.split("\n\n").map(whole).join("\n\n") : one };
      });
      if (shown.some((q, i) => q.question !== questions[i].question)) notice = questionNotice(shown.length === 1 ? shown[0].question : "", shown);
      questions = shown;
      for (const line of this.asks) line.fold(words);
      this.asks = [];
      this.waitingQuestion = new QuestionLine(questions);
      this.waitingQuestion.setText(DIM(inert(notice)));
      this.chat.addChild(new T.Spacer(1));
      this.chat.addChild(this.waitingQuestion);
    } else if (!same && notice) this.say(notice, "info", inert);
    if (unsent) {
      for (const line of this.promise) this.chat.removeChild(line);
      this.say(NOT_SENT, "warning");
    }
    this.drawStatus();
  }

  async copyAnswer() {
    if (!this.copyable) return this.say("No answer to copy yet.", "warning");
    try {
      await this.copyToClipboard(this.copyable);
      this.say("Copied the last answer to the local clipboard.");
    } catch {
      this.say("Could not copy the last answer to the local clipboard.", "warning");
    }
  }

  /** The commands still running here are let go: `why` is said in the box of each, whose result did not come. */
  clearShells(why = "The connection was lost. The result is not known here yet.") {
    clearImmediate(this.shellNotice);
    for (const { component, command, recordId, before } of this.shells.values()) {
      this.lostShells.push({ command, recordId, before });
      component.appendOutput(why);
      component.setComplete(undefined, false);
    }
    this.shells.clear();
    this.drawnShells.clear();
    this.shellCounts.clear();
  }

  /** Let the live frames arriving with this history settle before warning about missing results. */
  reportLostShells() {
    for (const { command, recordId, before } of this.lostShells.splice(0)) {
      const arrived = recordId !== undefined ? this.drawnShells.has(recordId) : (this.shellCounts.get(command) ?? 0) > before;
      if (!arrived) this.say("The connection was lost while `" + command + "` ran. Its result appears here if it ran.", "warning");
    }
  }

  bash(command) {
    const component = new P.BashExecutionComponent(inertPlain(command), this.ui);
    component.setExpanded(this.expanded);
    this.chat.addChild(component);
    this.ui.requestRender();
    return component;
  }

  finishShell(message, request) {
    if (this.drawnShells.has(message.id)) return;
    this.drawnShells.add(message.id);
    this.shellCounts.set(message.command, (this.shellCounts.get(message.command) ?? 0) + 1);
    // The journal echo and the direct answer may arrive in either order.
    const own = this.shells.get(request) ?? [...this.shells.values()].find((one) => one.recordId === message.id);
    const component = own?.component ?? this.bash(message.command);
    if (own) this.shells.delete(own.id);
    component.appendOutput(inert(message.output));
    if (message.exitCode === null) {
      const newline = message.output && !message.output.endsWith("\n") ? "\n" : "";
      component.appendOutput(newline + "[ended by a signal]");
    }
    component.setComplete(message.exitCode ?? undefined, message.output.startsWith("[interrupted:"));
    this.ui.requestRender();
  }

  async runShell(text, command) {
    if (!this.synced || this.park || this.stopRequest?.kept) {
      this.giveBack(text);
      const why = this.park?.mode === "paused" ? "The run is paused"
        : this.park?.mode === "completed" ? "The run has ended"
        : this.park ? "The run is waiting for an answer"
        : this.synced ? "A stop is still on its way"
        : this.attached || this.link === "reconnecting" ? "The terminal is reconnecting"
        : "The terminal is still attaching";
      return this.say(why + ", so the command stays in the editor.", "warning");
    }
    const id = this.id();
    const component = this.bash(command);
    const before = this.unread ? Infinity : this.shellCounts.get(command) ?? 0;
    this.shells.set(id, { id, command, before, component });
    const answer = await this.send({ type: "user_shell", id, command });
    if (!this.shells.delete(id)) return;
    component.setComplete(undefined, true);
    this.chat.removeChild(component);
    if (answer.error && (!answer.disconnected || answer.unsent)) {
      this.giveBack(text);
      this.refusal(answer.error, "user_shell");
    } else this.say("The command's result is unknown. Check before repeating it.", "warning");
  }

  submit(text, followUp) {
    const asked = commandFor(text, { working: this.working, followUp });
    if (text.trimStart().startsWith("!")) {
      this.remember(text);
      if (asked.shell) return void this.runShell(text, asked.shell);
      this.giveBack(text);
      return this.say(asked.refused, "warning");
    }
    // Paused: Enter wakes the run, and a message goes to it once it is back.
    if (this.park?.mode === "paused" && (!asked || asked.send)) {
      if (asked) {
        this.remember(text);
        this.queued = { text, followUp };
        this.promised("Waking the run: your message is sent once it is back.");
      }
      return this.wake(true);
    }
    // Completed or waiting on a question: a message goes out through POST /runs/{id}/messages.
    if (this.park && asked?.send) {
      this.remember(text);
      return this.wake(this.outgoing(text, this.park));
    }
    if (!asked) return;
    this.remember(text);
    if (asked.local === "quit") return this.quit("quit");
    if (asked.local === "help") return this.say(HELP);
    if (asked.local === "hotkeys") {
      const rows = Object.entries(APP_KEYS).map(([action, { description }]) => {
        const keys = this.keys.getKeys(action).join("/").replace("escape", "esc").replace(/\b\w/g, (c) => c.toUpperCase());
        return `${keys}  ${description}`;
      });
      return this.say(rows.join("\n"));
    }
    if (asked.local === "copy") return this.copyAnswer();
    if (asked.local === "session") return this.say(`Run ${this.runId}\nModel ${this.model || "unknown"}\n${this.back}`);
    if (asked.refused) return this.say(asked.refused, "warning");
    if (this.kept) return this.editor.setText(text), this.say("agentrun: your message before this one goes in first", "warning");
    // Before the first attach or while reconnecting: one line waits and goes in once the history is drawn, and after a kept stop.
    const ready = this.synced && !this.stopRequest?.kept;
    if (!ready && !this.queued && !this.blocked && !this.sending) {
      this.queued = { text, followUp };
      return this.promised(this.synced || this.link === "reconnecting" ? "Reconnecting: your message is sent once the run is back." : "Attaching: your message is sent once the run is there.");
    }
    if (!ready) {
      this.editor.setText(text);
      return this.say("Not attached: the text stays in the editor until the run is back.", "warning");
    }
    // Only the preview goes here. The chat waits for message_end, and a refusal comes in the ack.
    if (this.lost?.text === asked.send.message) return void this.again(text);
    this.lost = undefined;
    const preview = new DimLine(`Sending: ${inertPlain(asked.send.message).replace(/\s+/g, " ")}`);
    this.previews.addChild(preview);
    this.ui.requestRender();
    const sent = { text: inert(asked.send.message).trim(), preview };
    sent.before = this.unread ? Infinity : this.mine.get(sent.text) ?? 0;
    // An answered message that is drawn is done with, whatever its words: a long connection keeps none of them.
    this.out = this.out.filter((one) => !((one.lost && one.text === sent.text) || (one.answered && this.holds(one))));
    sent.ahead = this.out.filter((one) => one.text === sent.text && !this.holds(one)).length;
    this.out.push(sent);
    this.unbegun.push(sent);
    this.send(asked.send).then((answer) => {
      // Acceptance can precede both the echo and the queue update.
      if (!answer.error) return void (sent.answered = true);
      this.previews.removeChild(preview);
      if (answer.lostAck) {
        sent.lost = inertPlain(answer.error.message);
        // The history can be drawn before the loss is told.
        if (this.synced && this.holds(sent)) return this.seen();
      } else {
        // Refused, it will never be drawn: those sent after it wait for one copy less.
        for (const one of this.out.slice(this.out.indexOf(sent) + 1)) if (one.text === sent.text && one.ahead) one.ahead--;
        this.out = this.out.filter((one) => one !== sent);
      }
      if (!answer.disconnected) {
        this.unbegun = this.unbegun.filter((one) => one !== sent);
        if (this.stopRequest?.next === sent) this.stopRequest = undefined;
        this.giveBack(text);
      }
      this.refusal(answer.error, asked.send.type);
    });
  }

  addQuestion(questions) {
    const line = new QuestionLine(questions);
    this.chat.addChild(line);
    this.asks.push(line);
    return line;
  }

  finishQuestion() {
    this.waitingQuestion?.compact();
    this.waitingQuestion = undefined;
    this.asks = [];
  }

  tool(name, id, args) {
    if (name === "ask_person") {
      const line = this.addQuestion(visibleQuestions(args?.questions, args?.question));
      this.tools.set(id, line);
      return line;
    }
    // No image of a result is drawn: its bytes would be decoded here and written to the terminal in its image protocol.
    const plainName = typeof name === "string" ? inertPlain(name) : name;
    const component = new P.ToolExecutionComponent(plainName, id, args, { showImages: false }, this.definitions.get(plainName), this.ui, CWD);
    component.setExpanded(this.expanded);
    this.chat.addChild(component);
    this.tools.set(id, component);
    return component;
  }

  /** One frame of the run's, already inert: a history draws the screen anew, a live message or piece is drawn on top of
   *  the history this connection drew. */
  frame(frame) {
    if (Array.isArray(frame.history) || typeof frame.error === "string") return this.history(frame);
    if (!this.synced) return;
    if (frame.live && typeof frame.live === "object") return this.live(frame.live);
    if (frame.message && typeof frame.message === "object") this.event(frame.message);
  }

  /** Removes the streaming assistant component when one is on screen. */
  clearStreaming(render = true) {
    const streaming = this.streaming;
    this.streaming = undefined;
    if (!streaming?.component) return;
    this.chat.removeChild(streaming.component);
    if (render) this.ui.requestRender();
  }

  /** One piece of an assistant answer being written (`{ live: { id, at, text } }` or `{ live: { id, clear: true } }`),
   *  drawn in place with pi's AssistantMessageComponent and replaced when `message_end` arrives. */
  live(piece) {
    if (typeof piece.id !== "string") return;
    if (piece.clear === true) {
      if (this.streaming?.id === piece.id) this.clearStreaming();
      return;
    }
    if (!Number.isSafeInteger(piece.at) || typeof piece.text !== "string" || !piece.text) return;
    let removed = false;
    if (this.streaming && this.streaming.id !== piece.id) {
      removed = Boolean(this.streaming.component);
      this.clearStreaming(false);
    }
    if (!this.streaming) this.streaming = { id: piece.id, blocks: new Map(), component: undefined, shown: "" };
    const { blocks } = this.streaming;
    blocks.set(piece.at, (blocks.get(piece.at) ?? "") + piece.text);
    const content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => ({ type: "text", text }));
    const shown = content.map((part) => part.text.trim()).filter(Boolean).join("\0");
    if (!shown || shown === this.streaming.shown) {
      if (removed) this.ui.requestRender();
      return;
    }
    this.streaming.shown = shown;
    const message = { role: "assistant", content, stopReason: "stop" };
    if (!this.streaming.component) {
      this.streaming.component = new P.AssistantMessageComponent(undefined, false, this.md);
      this.chat.addChild(this.streaming.component);
    }
    this.streaming.component.updateContent(message, true);
    this.ui.requestRender();
  }

  /** The chat drawn anew from the run's history, as pi's interactive mode draws a session it opens. A history the run
   *  could not read is said so, never drawn as an empty conversation. */
  history(frame) {
    this.clearShells();
    this.streaming = undefined;
    this.chat.clear();
    this.copyable = "";
    this.waitingQuestion = undefined;
    this.asks = [];
    this.pending.clear();
    this.tools.clear();
    // Counted before the chat is cleared: an answered message that is drawn is done with.
    this.out = this.out.filter((one) => !(one.answered && this.holds(one)));
    this.mine.clear();
    this.unread = typeof frame.error === "string";
    this.lastUser = undefined;
    this.stopped = false;
    this.previews.clear();
    this.synced = true;
    this.attached = true;
    this.park = this.parkId = undefined;
    this.blocked = false;
    this.sending = undefined;
    this.unbegun = [];
    this.working = frame.open === true;
    this.model = typeof frame.model === "string" ? inertPlain(frame.model) : undefined;
    // The run says its background commands after a history when it has any; an older server never does.
    this.background = 0;
    if (typeof frame.error === "string") this.say(frame.error, "error");
    else {
      if (frame.truncated === true) this.say("agentrun: only the latest part of this run's conversation is shown");
      for (const message of frame.history) {
        try {
          this.addMessage(message);
        } catch {
          // A message pi's components cannot draw is left out, and the history after it is drawn.
        }
      }
      this.recall(frame.history.filter((message) => message?.role === "user" && !originNotice(message)).map((message) => {
        try {
          return userText(message);
        } catch {
          return "";
        }
      }));
    }
    this.seen();
    if (this.lostShells.length) this.shellNotice = setImmediate(() => this.reportLostShells());
    // A history can hold fewer of the earlier copies (a cut one does); one that could not be read says nothing.
    if (!this.unread) for (const one of this.out) one.before = Math.min(one.before, this.mine.get(one.text) ?? 0);
    // Its first copy may still be on the way: one more than this history has.
    if (this.lost) this.lost.had = Math.min(this.lost.had, this.mine.get(this.lost.text) ?? 0);
    for (const text of this.held.splice(0)) this.say(text, "error");
    if (this.takenBack) this.say(TAKEN_BACK);
    this.takenBack = false;
    this.setLink("attached");
    this.drawStatus();
    if (this.stopRequest?.kept) void this.replayStop(typeof frame.error === "string");
    else this.sendQueued();
  }

  /** The message that waited for this connection goes in. */
  sendQueued() {
    const queued = this.queued;
    this.queued = undefined;
    // A question is about to be shown below: what was typed before it is no answer to it.
    this.gaveBack = this.asking && queued !== undefined;
    if (this.gaveBack) this.restore(queued.text);
    else if (queued) this.submit(queued.text, queued.followUp);
  }

  /** One of this terminal's own messages came back: in a turn that runs already, or its own turn begins now. One the run
   *  cut a held value from, or withheld as too large, is known by its order alone. */
  placed(message) {
    if (message.role === "assistant") return this.turned();
    if (message.role !== "user") return;
    if (originNotice(message)) {
      this.stopped = false;
      return;
    }
    const text = userText(message).trim();
    const out = this.unbegun.filter((one) => !one.drawn);
    const own = out.find((one) => one.text === text) ?? (/\[redacted\]|^\[too large to show\]$/.test(text) ? out[0] : undefined);
    // The next user message can arrive without agent_settled for the previous turn.
    this.stopped = Boolean(own?.stopped);
    if (!own) return;
    this.previews.removeChild(own.preview);
    if (!this.working) own.drawn = true;
    else this.unbegun = this.unbegun.filter((one) => one !== own);
  }

  /** The turn of what the run sent back has begun, or is over: an Esc is no longer its message's. */
  turned() {
    this.unbegun = this.unbegun.filter((one) => !one.drawn);
  }

  addMessage(message) {
    switch (message.role) {
      case "bashExecution":
        return this.finishShell(message);
      case "user": {
        this.lastUser = undefined;
        const text = userText(message);
        if (!text) return;
        this.finishQuestion();
        const notice = originNotice(message);
        // Counted under its notice too, so an Esc in its turn finds that turn again after a cut, and no person's message does.
        // No text drawn or typed here holds a NUL.
        const key = notice ? `${notice}\0${text.trim()}` : text.trim();
        this.lastUser = key;
        this.mine.set(key, (this.mine.get(key) ?? 0) + 1);
        if (notice) return this.say(`${notice}\n${text}`, "info", inert);
        if (this.chat.children.length) this.chat.addChild(new T.Spacer(1));
        this.chat.addChild(new P.UserMessageComponent(text, this.md));
        return;
      }
      case "assistant": {
        const streaming = this.streaming;
        this.streaming = undefined;
        if (streaming?.component && this.chat.children.at(-1) === streaming.component) {
          streaming.component.updateContent(message, false);
        } else {
          if (streaming?.component) this.chat.removeChild(streaming.component);
          this.chat.addChild(new P.AssistantMessageComponent(message, false, this.md));
        }
        const reply = message.content.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("").trim();
        if (reply) this.lastAnswer = reply;
        // As in pi, an empty final answer supersedes the previous one, a tool-only message does not.
        if (reply || message.stopReason === "stop") this.copyable = reply;
        const failed = message.stopReason === "aborted" || message.stopReason === "error";
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const component = this.tool(part.name, part.id, part.arguments);
          if (failed) component.updateResult({ content: [{ type: "text", text: message.errorMessage || (message.stopReason === "aborted" ? "Operation aborted" : "Error") }], isError: true }), this.tools.delete(part.id);
        }
        return;
      }
      case "toolResult": {
        const tool = this.tools.get(message.toolCallId) ?? (message.toolName === "ask_person" ? this.tool(message.toolName, message.toolCallId) : undefined);
        tool?.updateResult({ ...message, content: plainNotes(message.content, message.isError) });
        this.tools.delete(message.toolCallId);
        return;
      }
      default:
        return;
    }
  }

  /** One of the run's live events (the attach frames' pi events), drawn as pi's interactive mode draws it. */
  event(event) {
    switch (event.type) {
      case "shell_started": {
        const shell = this.shells.get(event.request);
        if (shell) shell.recordId = event.id;
        return;
      }
      case "shell_result":
        this.finishShell(event.message, event.request);
        if (event.warning) this.say(event.warning, "warning");
        return;
      case "agent_start":
        this.working = true;
        // Esc can also fall between the echo and agent_start.
        const drawn = this.unbegun.findLast((one) => one.drawn);
        if (drawn?.stopped && drawn.text === this.lastUser) this.stopped = true;
        this.turned();
        return this.drawStatus();
      case "agent_settled":
        this.stopped = false;
        if (this.stopRequest?.kept) this.stopRequest.settled = true;
        else this.stopRequest = undefined;
        this.working = false;
        this.clearStreaming(false);
        this.turned();
        // A call the stopped turn left with no result is said stopped, as pi says it.
        if (event.aborted === true) for (const tool of this.tools.values()) tool.updateResult({ content: [{ type: "text", text: "Operation aborted" }], isError: true });
        this.tools.clear();
        return this.drawStatus();
      case "background":
        this.background = Array.isArray(event.tasks) ? event.tasks.length : 0;
        return this.drawFooter();
      case "queue_update": {
        this.pending.clear();
        for (const text of [...(event.steering ?? []), ...(event.followUp ?? [])]) {
          const sent = this.unbegun.find((one) => one.text === text && this.previews.children.includes(one.preview));
          if (sent) this.previews.removeChild(sent.preview);
        }
        for (const text of event.steering ?? []) this.pending.addChild(new T.Text(DIM(`Steering: ${text}`), 1, 0));
        for (const text of event.followUp ?? []) this.pending.addChild(new T.Text(DIM(`Follow-up: ${text}`), 1, 0));
        return this.ui.requestRender();
      }
      case "message_end":
        // Any user message is drawn here, this terminal's own among them: it was never drawn as it was typed.
        if (event.message && typeof event.message === "object") this.addMessage(event.message), this.seen(), this.placed(event.message);
        return this.ui.requestRender();
      case "tool_execution_start":
        (this.tools.get(event.toolCallId) ?? this.tool(event.toolName, event.toolCallId, event.args)).markExecutionStarted?.();
        return this.ui.requestRender();
      case "tool_execution_end": {
        const tool = this.tools.get(event.toolCallId) ?? this.tool(event.toolName, event.toolCallId, event.args);
        tool.updateResult({ ...event.result, content: plainNotes(event.result?.content, event.isError), isError: event.isError, durationMs: event.durationMs });
        this.tools.delete(event.toolCallId);
        return this.ui.requestRender();
      }
      default:
        return undefined;
    }
  }
}

/**
 * The TUI on run `runId` until the person leaves, the run's attach closes for good, or `ended` resolves (the run's end,
 * as the caller reads it). The `agentrun pi` command calls this; all it needs of the server is in `attach`.
 *
 * `attach({ say, signal })` opens the run's attach WebSocket (`/v2/runs/{run_id}/attach/pi` with the person's key in
 * its header) and resolves it: anything with send, close, readyState and addEventListener, as Node's WebSocket. It is
 * called at the start, again after each close the TUI redials at (REDIAL) and after a history the run could not read
 * (UNREAD_TRIES), and the run sends a fresh history on each.
 * It may wait for the run first, saying its phase with `say(phase)` (drawn in the footer), and is called off with
 * `signal` when the TUI ends (a socket it resolves after that is closed). Its throw ends the TUI: it throws at a
 * refused handshake (401, 403) itself, since Node's WebSocket closes a socket refused before it opened with 1006, which
 * the TUI redials at.
 *
 * A run paused with nothing to do (its close RUN_PAUSED, an `attach` that resolves nothing, or a read saying so) is not
 * dialed until Enter or a read that finds it woken. `attach` is told `wake` for Enter's dial alone. `pausing` is handed
 * `{ asleep(), looking() }`: `looking()`, called before a read of the run, answers what to hand that read's answer to.
 *
 * `talk(signal)` reads the conversation from the run's timeline (PiScreen drawTalk). A question found before any history
 * is drawn is shown below the history of the run's session, or, with no session, below what `talk` reads; after `talkMs`
 * it is shown whatever came.
 *
 * `terminal`: where it draws and reads keys, pi-tui's ProcessTerminal on this process's stdin and stdout unless given (a
 * test's own); the caller checks both are a TTY. `redialMs`: the first wait before a redial.
 *
 * Resolves how it ended: `{ left }` (the person left with Ctrl+D or /quit, "quit", or the process got SIGTERM or SIGHUP,
 * "signal" with `signal`; the run goes on), `{ ended }` (`ended`'s value), `{ closed: { code, reason } }` (a close it does not redial
 * at: the run's end, a refusal), or `{ failed }` (`attach` threw it). A stop not sent yet says `unsentStop`, one sent
 * and not answered `unsureStop`. A `left` of a paused run says `paused`, one with a
 * message still waiting for the run `unsent`, one whose message the server has not answered `unsure`, and one of a run that
 * ended or asks a question `parked` ("completed", "question"). The screen is stopped before it resolves.
 */
export async function runPiTui({ runId, back, attach, post, terminal = new T.ProcessTerminal(), ended, redialMs = 250, pausing, talk, talkMs = WATCH_MS, copyToClipboard }) {
  let socket;
  let finished;
  const done = new Promise((resolve) => (finished = resolve));
  /** The commands sent that wait on the run's answer, by ack. */
  const waiting = new Map();
  /** Sends `command` under an ack of its own: resolves with the run's answer, `{ ack }` or `{ ack, error }`. */
  const send = (command) => new Promise((resolve) => {
    if (socket?.readyState !== 1) return resolve({ disconnected: true, unsent: true, error: { message: "agentrun: not connected to the run: send it again in a moment" } });
    const ack = screen.id();
    waiting.set(ack, resolve);
    socket.send(JSON.stringify({ event: command, ack }));
  });
  const screen = new PiScreen({ terminal, send, runId, back, copyToClipboard, quit: (why) => finished({ left: why }), wake: (asked) => wake(asked), post: (sent) => post(sent, off.signal) });
  let leaving = false;
  const off = new AbortController();
  /** While parked: the promise of what wakes it (true: Enter to wake, object: message to POST, false: woken elsewhere). */
  let parked;
  let carried;
  /** Enter's dial is out: a read may still say paused. */
  let waking = false;
  /** Lets go of the open socket, as of one closed for a pause. */
  let drop;
  /** Counts pauses, wakes and connections: a read begun before the latest says nothing. */
  let turn = 0;
  /** Whether the read before said completed while a connection stood open. */
  let over = false;
  /** The dials in a row made for a history the run could not read; a history that was read sets it back. */
  let tries = 0;
  /** The open connection: whether it brought a history that was read, and, once one of its could not be, the timer that
   *  ends the wait for its commands' answers. */
  let read = false;
  let unread;
  const pause = (mode = "paused", info = {}) => {
    if (waking || leaving) return;
    if (parked && screen.park?.mode === mode && screen.parkId === (info.id ?? mode) && !info.answer) return;
    turn++;
    const queued = screen.pause(mode, info);
    if (queued) {
      const send = screen.outgoing(queued.text, { mode, id: info.id ?? mode, at: info.at });
      if (parked) wake(send);
      else carried = send;
      return void drop?.();
    }
    if (!parked) {
      let resolve;
      parked = { promise: new Promise((settle) => (resolve = settle)) };
      parked.resolve = resolve;
    }
    drop?.();
  };
  /** A question found with no conversation on the screen yet, until it is shown below one. */
  let opening;
  const settled = () => {
    clearTimeout(opening?.timer);
    opening = undefined;
    screen.asking = false;
  };
  /** Shows the question that waits: below the history drawn meanwhile, else below what `talk` has read by now. */
  const show = () => {
    if (!opening || leaving || waking) return;
    const { info, read } = opening;
    settled();
    if (!screen.attached) screen.drawTalk(read);
    pause("question", info);
  };
  /** A question to park on: at once on a screen that has the conversation, else once it does (`opening`). */
  const ask = (info) => {
    if (!talk || screen.attached || screen.talked) return pause("question", info);
    if (!opening) {
      const one = { read: undefined, timer: setTimeout(show, talkMs) };
      one.done = Promise.resolve(talk(AbortSignal.any([off.signal, AbortSignal.timeout(talkMs)]))).then((read) => void (one.read = read), () => undefined);
      opening = one;
      screen.asking = true;
    }
    opening.info = info;
  };
  const wake = (asked, answer) => {
    if (!parked) return;
    turn++;
    if (asked === false) screen.finishQuestion();
    screen.park = undefined;
    screen.setLink(typeof asked === "object" ? "sending" : waitWords(answer));
    parked.resolve(asked);
  };
  pausing?.({
    asleep: () => screen.asleep,
    told: (line) => screen.say(line, "error"),
    keeping: (line, lost) => screen.keep(line, lost),
    looking: () => {
      const at = turn;
      return (answer) => {
        if (at !== turn || screen.sending) return;
        const to = parkOf(answer);
        // The server closes the connection of a run that ends, which ends the TUI. Still open at the next read, it is a
        // dead one (a closed laptop, a lost network): let go.
        const closing = to?.park === "completed" && screen.synced && !over;
        over = to?.park === "completed" && screen.synced;
        if (closing) return;
        if (to?.park === "question") ask(to);
        else if (to) settled(), pause(to.park, to);
        else if (wokenOf(answer)) settled(), wake(false, answer);
      };
    },
  });

  /** One text frame of the run's: parsed, made inert whole, then an ack's answer handed to its sender, any other drawn.
   *  A frame that is no JSON object, or that cannot be drawn, is dropped; the next history draws the screen anew. */
  const onFrame = (data) => {
    let frame;
    try {
      frame = inert(JSON.parse(data));
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
    if (typeof frame.ack === "string") {
      const resolve = waiting.get(frame.ack);
      waiting.delete(frame.ack);
      resolve?.(frame);
      if (unread && !waiting.size) drop?.(UNREAD_CLOSE);
      return;
    }
    // About to be let go: nothing else it says is drawn, the next history has it.
    if (unread) return;
    if (typeof frame.error === "string" && tries < UNREAD_TRIES) {
      tries++;
      screen.readAgain();
      unread = setTimeout(() => drop?.(UNREAD_CLOSE), UNREAD_ACK_MS);
      if (!waiting.size) drop?.(UNREAD_CLOSE);
      return;
    }
    if (Array.isArray(frame.history) && typeof frame.error !== "string") (tries = 0), (read = true);
    try {
      screen.frame(frame);
    } catch {
      // Dropped, as said above.
    }
    if (screen.attached) show();
  };

  const dial = async () => {
    for (let delay = redialMs; !leaving; ) {
      const asked = carried ?? (parked ? await parked.promise : false);
      carried = undefined;
      if (leaving) return;
      parked = undefined;
      waking = Boolean(asked);
      let ws;
      try {
        ws = await attach({ say: (phase, opts) => screen.asleep || screen.setLink(phase, opts), signal: off.signal, wake: asked === true, send: typeof asked === "object" ? asked : undefined });
      } catch (error) {
        return void finished({ failed: error });
      }
      waking = false;
      // A leave while it dialed: the new socket goes too, and nothing holds the process open.
      if (leaving) return void ws?.close?.(1000);
      // Parked (paused, completed, or pending question), as the dial found it or a read did meanwhile.
      if (!ws || ws.park || parked) {
        ws?.close?.(1000);
        if (ws?.restore) screen.restore(ws.restore);
        if (ws?.say) screen.notSent(ws.say, ws.kind);
        if (ws?.lost) screen.lost = asked;
        // A read parked it while a connection came: its park stands.
        if (ws?.park === "question") {
          // No session: the conversation is read from the timeline, and the question shown below it.
          ask(ws);
          await opening?.done;
          show();
        } else if (ws?.park || !parked) settled(), pause(ws?.park ?? "paused", ws ?? {});
        continue;
      }
      turn++;
      socket = ws;
      read = false;
      unread = undefined;
      ws.addEventListener("message", (event) => socket === ws && typeof event.data === "string" && onFrame(event.data));
      ws.addEventListener("error", () => {});
      const { code, reason } = await new Promise((resolve) => {
        ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }));
        drop = (how = RUN_PAUSED) => resolve(how);
      });
      drop = undefined;
      socket = undefined;
      clearTimeout(unread);
      const drew = screen.synced || read;
      const paused = !leaving && code === RUN_PAUSED.code && reason === RUN_PAUSED.reason;
      const again = !leaving && REDIAL.has(code);
      // Detached first, so what the waiting messages are told is said again under the next history.
      if (paused && !parked) pause();
      else if (again && !unread) screen.detached("reconnecting");
      else if (again) screen.clearShells();
      for (const resolve of waiting.values()) resolve({ disconnected: true, lostAck: true, error: { message: LOST } });
      waiting.clear();
      if (leaving) return;
      if (paused) {
        ws.close(1000);
        delay = redialMs;
        continue;
      }
      if (!again) return void finished({ closed: { code, reason } });
      if (unread) ws.close(1000);
      // Again soon after a connection that drew its history; slower each time one closes before it does.
      delay = drew ? redialMs : Math.min(delay * 2, REDIAL_MAX_MS);
      await sleep(delay, undefined, { signal: off.signal }).catch(() => undefined);
    }
  };

  screen.start();
  const signals = ["SIGTERM", "SIGHUP"].map((signal) => [signal, () => finished({ left: "signal", signal })]);
  for (const [signal, onSignal] of signals) process.on(signal, onSignal);
  void ended?.then((value) => finished({ ended: value }), () => undefined);
  void dial();
  const result = await done;
  leaving = true;
  off.abort();
  clearTimeout(opening?.timer);
  clearTimeout(unread);
  for (const [signal, onSignal] of signals) process.off(signal, onSignal);
  socket?.close(1000);
  await screen.stop();
  const stop = screen.stopRequest;
  const waitingStop = !stop ? {} : stop.kept && !stop.lostAck ? { unsentStop: true } : { unsureStop: true };
  return { ...result, ...waitingStop, ...(result.left && screen.park ? (screen.park.mode === "paused" ? { paused: true } : { parked: screen.park.mode }) : {}), ...(screen.queued || screen.kept === "unsent" ? { unsent: true } : {}), ...(screen.kept === "unsure" || (screen.sending && !screen.kept) ? { unsure: true } : {}) };
}
