// The laptop half of `agentrun claude`: the stock Claude Code TUI, unmodified, as a client of a run on the claude-agent
// harness. The TUI runs as `claude --cloud session_<run>`: a thin client of Anthropic's session service, which this file
// answers on this machine. Nothing it serves comes from Anthropic, and nothing is sent there.
//
// The TUI reaches its service through HTTPS_PROXY. That proxy listens on 127.0.0.1 only, behind a password made at each
// start. It ends TLS for the Anthropic hosts the TUI calls, with a certificate from a CA made for this start alone (its
// key never leaves this process; name-constrained to those domains; given to the TUI alone through
// NODE_EXTRA_CA_CERTS), and refuses every other host. It never forwards a byte upstream. Behind it, this file answers the session routes from one WebSocket to the
// run (the attach frames: history, live messages, acks) and the TUI's startup calls with fixed stubs.
//
// `agentrun claude` (claude.mjs) starts the run, opens the socket and launches the TUI with claudeLaunch's env and args.
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, timingSafeEqual } from "node:crypto";
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { STATUS_CODES, createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { createSecureContext } from "node:tls";
import { printable } from "./follow.mjs";
import { PAUSED_WORDS, RUN_PAUSED, silentMsOf } from "./pane.mjs";
import { TEXT_ONLY } from "./run-line.mjs";

/** The domains the TUI calls (api.anthropic.com, platform.claude.com, claude.ai and the like): the CA may sign for them
 *  and their subdomains only, and the proxy ends TLS for them only. */
export const CA_DOMAINS = ["anthropic.com", "claude.ai", "claude.com"];
const served = (host) => CA_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));

/** The words a `/clear` gets, by any of its names: the run keeps one conversation. */
export const CLEAR_REFUSAL = "agentrun: a new conversation is a new run: start one with `agentrun claude`";
const CLEARS = /^\/(clear|new|reset)(\s|$)/;
/** Said under the TUI's own "Set effort level to ...", which it prints whatever the run answers. */
export const EFFORT_KEPT = "agentrun: not changed: this run keeps the effort it was started with";

/** A host tool's call as the TUI draws it natively: its native name, and the input fields that native tool's line reads
 *  (it draws nothing for a call it can't read: an Edit with no old_string, an Edit or a WebSearch with a field it doesn't
 *  know, a WebFetch with no prompt). A host tool reaches the TUI as `mcp__hands__<tool>`, which it draws as nothing at all
 *  in cloud mode.
 *  Display only: the journal and the console keep the real calls. */
const filePath = (input) => ({ ...input, file_path: input.file_path ?? input.path });
const edited = (input, side) => input[`${side}_string`] ?? (Array.isArray(input.edits) ? input.edits.map((edit) => edit?.[`${side}Text`] ?? "").join("\n") : "");
const searchQuery = (input) => {
  if (typeof input.query === "string" && input.query) return input.query;
  if (Array.isArray(input.queries)) {
    const joined = input.queries.filter((q) => typeof q === "string" && q).join(", ");
    if (joined) return joined;
  }
  return typeof input.objective === "string" ? input.objective : "";
};
export const NATIVE_TOOLS = {
  bash: ["Bash"],
  bash_background: ["Bash", ({ command, description }) => ({ command, ...(typeof description === "string" ? { description } : {}), run_in_background: true })],
  read: ["Read", filePath],
  write: ["Write", filePath],
  edit: ["Edit", (input) => ({ file_path: filePath(input).file_path, old_string: edited(input, "old"), new_string: edited(input, "new") })],
  glob: ["Glob"],
  grep: ["Grep"],
  web_fetch: ["WebFetch", (input) => ({ prompt: "", ...input })],
  web_search: ["WebSearch", (input) => ({ query: searchQuery(input) })],
};
const HOST_TOOL = /^mcp__hands__(.+)$/;
/** A model name the TUI's header may show: a run's message names it, so nothing else (no escape or control byte). */
const MODEL_NAME = /^[\w.:@/-]{1,100}$/;

/** Variables that quiet the TUI (no update, report, survey or install prompt), each checked with `--cloud`. Two are left
 *  out: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC and DISABLE_TELEMETRY each stop the feature-flag read, and without it
 *  `--cloud` refuses to attach ("not enabled for your account"). */
export const QUIET_ENV = {
  DISABLE_AUTOUPDATER: "1",
  DISABLE_UPDATES: "1",
  DISABLE_INSTALLATION_CHECKS: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_BUG_COMMAND: "1",
  DISABLE_FEEDBACK_COMMAND: "1",
  DISABLE_LOGIN_COMMAND: "1",
  DISABLE_INSTALL_GITHUB_APP_COMMAND: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
  // Its agents screen starts a daemon on this machine. This stops the daemon; the screen itself, see LEFT_MS.
  CLAUDE_CODE_DISABLE_AGENT_VIEW: "1",
};

/** The TUI's id for the run's session. The TUI takes `--cloud` as a session id only when it matches
 *  /^(session|cse)_[A-Za-z0-9_]+$/ (else it starts a new cloud session named by it), and run ids are UUIDs: each other
 *  character becomes `_`. One shim serves one run, so the id is never read back. */
export const sessionIdOf = (runId) => `session_${runId.replace(/[^A-Za-z0-9_]/g, "_")}`;

// --- The CA of one start: X.509 written with node:crypto alone (DER by hand), so nothing outside Node is needed. ---

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part)));
  const size = [];
  for (let n = body.length; n > 0; n >>= 8) size.unshift(n & 0xff);
  return Buffer.concat([Buffer.from([tag]), Buffer.from(body.length < 0x80 ? [body.length] : [0x80 | size.length, ...size]), body]);
};
const seq = (...parts) => der(0x30, ...parts);
const oid = (dotted) => {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * a + b];
  for (const n of rest) {
    const part = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) part.unshift((v & 0x7f) | 0x80);
    bytes.push(...part);
  }
  return der(0x06, Buffer.from(bytes));
};
const TRUE = der(0x01, Buffer.from([0xff]));
const utc = (date) => der(0x17, date.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z");
const cn = (text) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, text))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [TRUE] : []), der(0x04, value));
const keyId = (publicKey) => createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest().subarray(0, 20);
const DAY = 86_400_000;

/** A certificate, PEM: `subject`'s `publicKey`, signed by `signer` (issuer `issuer`), valid from an hour ago for `days`. */
function certificate({ subject, issuer, publicKey, signer, days, extensions }) {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const ecdsaSha256 = seq(oid("1.2.840.10045.4.3.2"));
  const now = Date.now();
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), ecdsaSha256, cn(issuer), seq(utc(new Date(now - 3_600_000)), utc(new Date(now + days * DAY))), cn(subject), publicKey.export({ type: "spki", format: "der" }), der(0xa3, seq(...extensions)));
  const body = seq(tbs, ecdsaSha256, der(0x03, Buffer.from([0]), sign("sha256", tbs, { key: signer, dsaEncoding: "der" })));
  return `-----BEGIN CERTIFICATE-----\n${body.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
}

/** How long the CA lasts: one start's, which a session never outlives. */
const CA_DAYS = 30;
/** How long a leaf lasts: the shim makes a new one before then. */
const LEAF_MS = DAY;
const CA_NAME = "AgentRun local CA for Claude Code";

/** A CA for one start, in memory: `{ key, pem, id }`. Its key is never written anywhere; its certificate reaches the TUI
 *  through the launch's throwaway folder (claudeLaunch). Its basic constraints allow no CA under it, and its name
 *  constraints permit CA_DOMAINS alone and exclude every IPv4 and IPv6 address. */
export function localCa() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const id = keyId(publicKey);
  const permitted = der(0xa0, ...CA_DOMAINS.map((domain) => seq(der(0x82, domain))));
  const excluded = der(0xa1, seq(der(0x87, Buffer.alloc(8))), seq(der(0x87, Buffer.alloc(32))));
  const pem = certificate({
    subject: CA_NAME,
    issuer: CA_NAME,
    publicKey,
    signer: privateKey,
    days: CA_DAYS,
    extensions: [ext("2.5.29.19", true, seq(TRUE, der(0x02, Buffer.from([0])))), ext("2.5.29.15", true, der(0x03, Buffer.from([1, 0x06]))), ext("2.5.29.30", true, seq(permitted, excluded)), ext("2.5.29.14", false, der(0x04, id))],
  });
  return { key: privateKey, pem, id };
}

/** A leaf for `host` alone, signed by `ca`, valid for LEAF_MS: `{ key, cert }`, PEM. */
export function leafFor(ca, host) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const cert = certificate({
    subject: host,
    issuer: CA_NAME,
    publicKey,
    signer: ca.key,
    days: LEAF_MS / DAY,
    extensions: [ext("2.5.29.19", true, seq()), ext("2.5.29.15", true, der(0x03, Buffer.from([7, 0x80]))), ext("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))), ext("2.5.29.17", false, seq(der(0x82, host))), ext("2.5.29.35", false, seq(der(0x80, ca.id)))],
  });
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }), cert };
}

// --- What the TUI is shown: the run's messages, renamed for display. ---

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text).join("\n") : "");
/** The first words of a typed message, on one line: enough for the person who typed it to know which one is meant. */
const firstWords = (content) => {
  const words = [...printable(textOf(content))];
  return words.length > 60 ? `${words.slice(0, 60).join("").trimEnd()}...` : words.join("");
};
const blocksOf = (message, type) => (Array.isArray(message.message?.content) ? message.message.content.filter((block) => block?.type === type) : []);
const toolOutput = (message) => blocksOf(message, "tool_result").length > 0;

/** The `_meta` key under which a run sends an edit's hunks beside its result (@parcha/agentrun-harness-claude). */
const EDIT_HUNKS = "agentrun/editHunks";
const isHunk = (hunk) => isObject(hunk) && ["oldStart", "oldLines", "newStart", "newLines"].every((key) => Number.isSafeInteger(hunk[key])) && Array.isArray(hunk.lines) && hunk.lines.every((line) => typeof line === "string" && /^[ +-]/.test(line));
/** A result's hunks, each whole, or undefined: none sent, or one that is no hunk (a line the server withheld). */
const hunksOf = (result) => {
  const hunks = result?._meta?.[EDIT_HUNKS];
  return Array.isArray(hunks) && hunks.length > 0 && hunks.every(isHunk) ? hunks : undefined;
};

// The pinned TUI has no native tool for reading a background command's output.
function backgroundLine(name, input) {
  const command = typeof input.id === "string" && /^\d+$/.test(input.id) ? `background command ${input.id}` : "the background command";
  switch (name) {
    case "bash_output": return `Read the output of ${command}`;
    case "bash_input":
      if (input.close !== true) return `Send input to ${command}`;
      return input.text ? `Send input to ${command}, then close its input` : `Close input to ${command}`;
    case "bash_signal": return `Send ${["TERM", "INT", "KILL"].includes(input.signal) ? input.signal : "a signal"} to ${command}`;
    case "bash_list": return "List background commands";
  }
}

const firstJson = (content) => {
  const line = textOf(content).split("\n", 1)[0].trim();
  if (!line.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(line);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};
const errorText = (json) => (typeof json.refused === "string" && json.refused) || (typeof json.error === "string" && json.error) || "failed";
const OMITTED = /^\[\d+ characters, not shown again here: read them in the console\]$/;
const fetchBytes = (json) => {
  if (typeof json.text === "string") return Buffer.byteLength(json.text);
  if (Array.isArray(json.found)) return json.found.reduce((sum, chunk) => sum + (typeof chunk?.text === "string" ? Buffer.byteLength(chunk.text) : 0), 0);
  return 0;
};

/** A call of ask_person in words, a line for each question with its choices in brackets, and under it what the agent shows
 *  of each choice (`preview`), which the TUI's picker does not draw; undefined when it holds none. */
function askedLine(input) {
  const line = (one) => {
    const labels = (Array.isArray(one?.options) ? one.options : []).filter((option) => typeof option?.label === "string").map((option) => printable(option.label));
    const previews = (Array.isArray(one?.options) ? one.options : []).filter((option) => typeof option?.label === "string" && typeof option.preview === "string" && option.preview.trim()).map(({ label, preview }) => {
      const fence = "`".repeat(Math.max(3, 1 + Math.max(0, ...(preview.match(/`+/g) ?? []).map((marks) => marks.length))));
      return `\n\n${printable(label)}:\n${fence}\n${preview.split("\n").map(plainLine).join("\n")}\n${fence}`;
    });
    return `${printable(one.question)}${labels.length ? ` [${labels.join(", ")}]` : ""}${previews.join("")}`;
  };
  const asked = [{ question: input.question }, ...(Array.isArray(input.questions) ? input.questions : [])].filter((one) => typeof one?.question === "string" && one.question.trim());
  return asked.length ? asked.map(line).join("\n") : undefined;
}

/** A run's open questions as the TUI's own picker takes them, or undefined where it can't show them all: it has a place only
 *  for a question with choices, and gives the answers back by the questions' words. */
export function pickable(questions) {
  if (!Array.isArray(questions) || !questions.length) return undefined;
  const shown = questions.map((one) => ({
    question: printable(one?.question ?? ""),
    header: printable(one?.header ?? ""),
    multiSelect: one?.multiSelect === true,
    options: (Array.isArray(one?.options) ? one.options : []).map((option) => ({ label: option?.label, description: printable(option?.description ?? "") })),
  }));
  const fits = shown.every(({ question, options }) => question && options.length >= 2 && options.every(({ label }) => typeof label === "string" && label && printable(label) === label));
  return fits && new Set(shown.map((one) => one.question)).size === shown.length ? shown : undefined;
}
const plainLine = (line) => line.replace(/[\p{Cc}\p{Cf}]/gu, " ");

/** What the person gave in the picker for `questions` (pickable's), as POST /runs/{run_id}/messages takes `answers`: a
 *  question left open is left out, and a note goes beside a pick alone. Where several can be picked, the picker joins them, and words of the person's own, with
 *  ", ", each one that holds a comma or a quotation mark as a JSON string. */
export function pickedAnswers(questions, { answers, annotations } = {}) {
  const items = (given) => [...given.matchAll(/("(?:[^"\\]|\\.)*")(?:, |$)|(.+?)(?:, |$)/gs)].map(([, quoted, plain]) => {
    try {
      return quoted === undefined ? plain : JSON.parse(quoted);
    } catch {
      return quoted;
    }
  });
  return questions.flatMap(({ question, multiSelect, options }, place) => {
    const given = isObject(answers) && Object.hasOwn(answers, question) ? answers[question] : undefined;
    if (typeof given !== "string" || !given.trim()) return [];
    const all = multiSelect ? items(given) : [given];
    const isLabel = (one) => options.some((option) => option.label === one);
    const picked = [...new Set(all.filter(isLabel))];
    const words = all.filter((one) => !isLabel(one));
    const own = words.join(", ");
    const note = isObject(annotations) && isObject(annotations[question]) && typeof annotations[question].notes === "string" ? annotations[question].notes.trim() : "";
    return [{ question: place, ...(picked.length ? { picked } : {}), ...(picked.length ? { ...(own ? { text: own } : {}), ...(note ? { note } : {}) } : { text: [own, note].filter(Boolean).join("\n") }) }];
  });
}

/** `message` as the TUI draws it. A host tool call (`mcp__hands__<tool>`) becomes its native call (NATIVE_TOOLS); one
 *  with no native tool becomes a line of text followed by the call under the run's name, so an error result still
 *  matches a call and is drawn under the line. `tools` remembers each host call by id: results of Bash, Edit, Write,
 *  WebFetch and WebSearch get their native `tool_use_result`, and any host tool's answer (but Bash's and Read's) whose
 *  first line is a JSON object with `ok: false` is drawn as an error. */
export function shownAs(message, tools) {
  if (message.type === "assistant" && Array.isArray(message.message?.content)) {
    const content = message.message.content.flatMap((block) => {
      const host = block?.type === "tool_use" && typeof block.name === "string" ? HOST_TOOL.exec(block.name) : null;
      if (!host) return [block];
      const input = isObject(block.input) ? block.input : {};
      const native = Object.hasOwn(NATIVE_TOOLS, host[1]) ? NATIVE_TOOLS[host[1]] : undefined;
      if (!native) {
        const args = Object.entries(input).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ");
        const line = { type: "text", text: backgroundLine(host[1], input) ?? (host[1] === "ask_person" ? askedLine(input) : undefined) ?? `${host[1]}(${args.length > 200 ? `${args.slice(0, 200)}…` : args})` };
        const call = { ...block, name: host[1] };
        tools.set(block.id, call);
        return [line, call];
      }
      const call = { ...block, name: native[0], input: native[1] ? native[1](input) : input };
      tools.set(block.id, call);
      return [call];
    });
    return { ...message, message: { ...message.message, content } };
  }
  if (message.type === "user" && toolOutput(message)) {
    let changed = false;
    const content = message.message.content.map((block) => {
      if (block?.type !== "tool_result") return block;
      const call = tools.get(block.tool_use_id);
      if (!call || call.name === "Bash" || call.name === "Read") return block;
      const json = firstJson(block.content);
      if (json?.ok !== false) return block;
      changed = true;
      return { ...block, is_error: true, content: errorText(json) };
    });
    const next = changed ? { ...message, message: { ...message.message, content } } : message;
    const resultOf = (name) => next.message.content.find((block) => block?.type === "tool_result" && tools.get(block.tool_use_id)?.name === name);
    const bash = resultOf("Bash");
    const edit = resultOf("Edit");
    const hunks = edit && !edit.is_error ? hunksOf(next.tool_use_result) : undefined;
    if (hunks) {
      const { input } = tools.get(edit.tool_use_id);
      return { ...next, tool_use_result: { filePath: input.file_path, oldString: input.old_string, newString: input.new_string, originalFile: null, structuredPatch: hunks, userModified: false, replaceAll: false } };
    }
    if (bash) {
      const text = textOf(bash.content);
      if (tools.get(bash.tool_use_id).input.run_in_background) {
        // The process limit error suggests other host tools by name.
        if (bash.is_error) {
          const stderr = text.replaceAll("bash_signal", "a signal").replaceAll("bash_list", "the background command list");
          const mapped = next.message.content.map((block) => (block === bash ? { ...block, content: stderr } : block));
          return { ...next, message: { ...next.message, content: mapped }, tool_use_result: { stdout: "", stderr, interrupted: false } };
        }
        // The start receipt carries instructions for the model, not stdout from the command.
        const id = /^Started background process (\d+)\b/.exec(text)?.[1];
        if (id) return { ...next, tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: id } };
      }
      return { ...next, tool_use_result: { stdout: bash.is_error ? "" : text, stderr: bash.is_error ? text : "", interrupted: false } };
    }
    const results = blocksOf(next, "tool_result");
    if (results.length === 1 && !results[0].is_error) {
      const only = results[0];
      const call = tools.get(only.tool_use_id);
      if (call?.name === "Write" && typeof call.input.content === "string" && !OMITTED.test(call.input.content)) {
        return { ...next, tool_use_result: { type: "create", filePath: call.input.file_path, content: call.input.content, structuredPatch: [], originalFile: null } };
      }
      if (call?.name === "WebFetch") {
        const json = firstJson(only.content);
        if (json && Number.isSafeInteger(json.status) && json.ok !== false) {
          const url = typeof json.url === "string" ? json.url : (typeof call.input.url === "string" ? call.input.url : "");
          return { ...next, tool_use_result: { bytes: fetchBytes(json), code: json.status, codeText: STATUS_CODES[json.status] ?? "", result: "", durationMs: 0, url } };
        }
      }
      if (call?.name === "WebSearch") {
        const json = firstJson(only.content);
        if (json && Array.isArray(json.results)) {
          const hits = json.results.filter(isObject).map((hit) => ({ title: typeof hit.title === "string" ? hit.title : "", url: typeof hit.url === "string" ? hit.url : "" }));
          return { ...next, tool_use_result: { query: typeof call.input.query === "string" ? call.input.query : "", results: [{ tool_use_id: only.tool_use_id, content: hits }], durationSeconds: 0, searchCount: 1 } };
        }
      }
    }
    return next;
  }
  return message;
}

// --- The shim. ---

/** Claude Code's own words for a call that a stop cut. 2.1.355 draws a result as interrupted by these words and the mark
 *  `non_execution_kind` together: one without the other is drawn as an error. */
const CUT = "[Request interrupted by user for tool use]";
/** The same for an answer that Esc cut: 2.1.355 draws it as "Interrupted" under what was written. */
const STOPPED = "[Request interrupted by user]";

/** The startup answers the TUI waits on, each the least that lets it go on. */
const PROFILE = {
  account: { uuid: "00000000-0000-4000-8000-000000000001", email: "agentrun@localhost", email_address: "agentrun@localhost", display_name: "AgentRun", full_name: "AgentRun", has_claude_max: true, has_claude_pro: false },
  organization: { uuid: "00000000-0000-4000-8000-000000000002", name: "AgentRun", organization_type: "claude_max", billing_type: "stripe_subscription", rate_limit_tier: "default_claude_max_20x", has_extra_usage_enabled: false },
};
/** The feature flag that lets `--cloud` attach to a session ("not enabled for your account" without it). */
const FEATURES = { features: { tengu_remote_backend: { defaultValue: true } } };

/** The close codes after which the shim dials the run again: the connection lost, the server going away or restarting.
 *  Any other close (the run's end, a refusal) is final. */
const REDIAL = new Set([1001, 1005, 1006, 1011, 1012, 1013, 1014]);
const ACK_ID = () => randomBytes(12).toString("base64url");
const LATE = Symbol("late");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Said of a message the run may or may not have. */
const LOST_WORDS = "agentrun: the connection to the run was lost before it answered; it may still have taken this message, so look for its reply before sending it again";
/** Said of a message typed behind one that was kept for the server's wait and then given back. */
const BEHIND_WORDS = "agentrun: your message was not sent: the one before it did not go in";
/** The answers to a second sending that are no refusal: it goes again in a moment. */
const BUSY = new Set(["idempotency_in_progress", "rate_limited"]);
const ASKS_NOW = "your message was not sent: the run waits on a question. Read it here, then send your answer";
const ESC_LOST = "agentrun: the connection to the run was lost before it answered your Esc. If the run is still at work, press Esc again";
/** What the run puts above a new day's first message. */
const DAY_LINE = /^Today is [^\n]+ \([^()\n]+\)\.\n\n/;
/** Whether `shown`, a message's text as its timeline row has it (a long one cut, ending in "..."), is that of the message `whole`. */
const isTextOf = (shown, whole) => shown === whole || (shown.length > 1_900 && shown.endsWith("...") && whole.startsWith(shown.slice(0, -3)));
/** Left (two Ctrl-C, or the left arrow twice), the TUI closes its stream, says so at /client/presence (`clear`), and with
 *  `--cloud` always goes on to its agents screen, whose new sessions no run would have. A leave with no stream open this
 *  long after is final: `closed` says `left`, and the TUI is to be ended. */
const LEFT_MS = 200;
/** The largest request body read. */
const MAX_BODY = 16 * 1024 * 1024;
/** The largest event sent to the run: its connection takes 1 MiB in one frame (the computer protocol's MAX_LINE_BYTES;
 *  over it the server closes with 1009), less room for the `{event, ack, again}` around it. */
const MAX_EVENT = 1024 * 1024 - 1024;
/** Between the header's two names: sent together, the TUI draws neither change. */
const RENAME_MS = 50;
/** While a turn works, how often the TUI is given its sign of work again: how long it may miss after a dialog closes. */
const WORK_MS = 2_000;

/**
 * Starts the shim for run `runId`: the proxy on 127.0.0.1, its CA, and the session behind it. `attach()` opens the run's attach
 * WebSocket (anything with send, close, readyState and addEventListener), called again after a lost connection; it retries
 * a passing failure itself, since a throw is final. Resolves once the run's first `history` frame is in: `{ sessionId,
 * proxyUrl, caPem, port, model, close(), closed }`, `model` the one that history's last reply names, if any, and `closed` a
 * promise of the final close `{ code, reason }` (`{ error }` when a redial fails, `{ left: true }` when the person left). Rejects when that first frame says the
 * conversation could not be read, or the socket closes first, or it is not in within `firstMs`: no TUI should open on an
 * empty conversation, nor wait on one that never comes. `started` is the model the run was started on, where the caller
 * knows it: the run's until its history names one. A connection lost and back within `quietMs` is not spoken of.
 * `state()` reads why the run has no session: asked when a dial after the first history finds none (the throw's `status`
 * 404; any other refusal, as access taken away, is final), and at the close that says the run ended. It answers
 * `{ paused: true }` (nothing to do: a turn typed here wakes it), `{ cap }` (what is said of a run at its cap),
 * `{ asks, id, at, questions }` (its question, what tells it from the next one, when it was asked, which `post` sends along,
 * and its questions with their choices, which the TUI's own picker shows), `{ unread: true }` (no answer came), `{ waits }` (what else it waits for a person for),
 * `{ ended, end, movedAt, answer, talk }` (an end a message goes on from, "completed" or "stopped", what tells it from the
 * next one, when the run had last moved at that read (`movedAt` here, for whoever wakes it), the run's last answer, and
 * where its timeline was read each message a person sent it and each answer, `{ type, text }`, oldest first), `{ over: true }`
 * (nothing more comes: final) or `{}` (its session is not up yet). The TUI stays through all but `over`, and through `cap`
 * only where the run was paused before it. `post(content, key, was)` sends the run a message without a session, its text or
 * the `{ answers }` picked, as the answer
 * to the question `was` (`state`'s answer) names, or to go on after its end: `{ id }`, `{ moved: true }` when the run
 * no longer waits on that question (`asks` with it: a run read as ended waits on one now), or `{ refused }` in words, with `unsure` when no answer came and the run may have the
 * message (`words`: what the server did say), or with pane.mjs notYet's fields when it is refused for now: with `ms`, the
 * message is kept that long and sent once more. The same key twice is one message.
 */
export async function startClaudeShim({ runId, attach, started: startedOn, log = () => {}, keepaliveMs = 15_000, ackMs = 25_000, redialMs = 1_000, quietMs = 5_000, folderMs = 1_000, firstMs = 60_000, holdMs = 20_000, nextMs = 2_000, silentMs = silentMsOf(), awayMs = 2_000, endingMs = 8_000, state = async () => ({}), post }) {
  const sessionId = sessionIdOf(runId);
  const ca = localCa();
  const secret = randomBytes(24).toString("base64url");
  const proxyAuth = createHash("sha256").update(`Basic ${Buffer.from(`agentrun:${secret}`).toString("base64")}`).digest();
  // The session's events, as the TUI reads them: sequence numbers are this process's own.
  const events = [];
  const uuids = new Set();
  // The turns typed in this terminal: each one's first words by its uuid, the id the run keeps it under. `told`: those the
  // person was told the run refused (`refusedHere`).
  const typed = new Map();
  const told = new Set();
  const tools = new Map();
  const waiting = new Set(); // the calls drawn with no result yet, by id
  // When each message no answer has named yet was typed or sent, by its id; when the turn now answered began for the
  // person, and the messages it took; and when the turn before it ended.
  const typedAt = new Map();
  let turnBegan;
  const turnTook = new Set();
  let lastTurnEnd;
  // The message a history gave as the open turn's start, and the messages whose turns are over, by their ids: none of
  // those is the start of a turn a later history finds open.
  let openedBy;
  const over = new Set();
  const timestampMs = (value) => {
    if (typeof value !== "string") return undefined;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  };
  let answer; // the model's answer they are part of
  const streams = new Set();
  const acks = new Map();
  let socket;
  let takesAgain = false; // this connection's history said the server takes a second sending of a message
  let works = false; // a `live` frame on this connection (a turn's start, an answer's piece), and no result of the run's since
  let stopping; // the request id of an Esc pressed in that turn, until it has ended or the run refused the stop
  let joined = false; // this connection's history ended in a turn that runs, and no `live` frame of it has come yet
  let stopped = false; // Esc stopped the last turn that the server said began
  // The messages the run was sent from here, by id, oldest first, that have no turn yet, each with the request id of an Esc
  // that was of it, until the run has answered that. The first with none is the next turn's, and the next Esc's.
  const unbegun = new Map();
  const nextUp = () => [...unbegun].find(([, esc]) => esc === undefined)?.[0];
  const escs = new Set(); // the request ids of the Escs sent on this connection that the run has not answered
  let escLost; // the line was lost before the run had answered one, `{ waits }`: whether a message waited for its turn then
  let nextLate; // ends the sign of work given for them after a stopped turn
  let typings = 0; // the messages and stops typed here
  let shut = false;
  // The run paused with nothing to do: nothing dials it until a turn typed here (`wake(true)`) or a message has woken it
  // (`woken()`, which `wake(false)` answers). `live`: told once the session's history is in again.
  let paused = false;
  // What was said of the cap a woken run waits at: said once, however often it is dialed, and to each turn typed meanwhile.
  let atCap;
  let wake;
  const live = [];
  const resumeWaiting = () => {
    for (const { resolve } of live.splice(0)) resolve();
  };
  // The turns that wait for it, by their first words: for the one who closes the terminal first.
  const held = new Map();
  // The turns the run refused because it is ending, and the line that still stood `endingMs` after such a refusal: a turn
  // refused on it waits for its close no more.
  const ending = new WeakSet();
  let stands;
  const untilWoken = () => new Promise((resolve) => (wake = (asked) => ((wake = undefined), resolve(asked))));
  // What the run was last read as while it has no session (`state`), with what was said of it; undefined while it has one.
  let away;
  let answered; // the question answered here, by its id: a read from before the answer names it once more
  // The last question said here, `{ at, typed, words, open }`: when it was asked, `typings` as it was said, and whether the
  // next message typed is its answer. A session held on it tells it by a frame of its own, on a run that `namesQuestions`
  // (its history said so): there each turn says which question it answers, as `marks` has it from when it was typed.
  let question;
  let namesQuestions = false;
  const marks = new WeakMap(); // a typed turn, `{ at, mine }`: the question it answers (null for none), and `typings` then
  const questionWords = (text) => `the run asks you: ${text} Your next message here is the answer.`;
  let picker; // the TUI's own picker, open on the run's question: its request's id, the question's, and what it shows
  let inWords; // the question the person answers by typing, by its id: they closed the picker, or its answer did not go in
  let keeping; // while a message is kept for the server's wait: resolves once it went in or was given back
  let doubted; // a kept message's first words, when an earlier send of it got no answer: the run may have it
  let givenBack = 0; // `typings` when a message sent with no session up was last given back: what was typed up to then does not go in
  let unsure; // the last message `post` got no answer for: the same words typed again go under its key, so they are one message
  // Said here with no session: the run's own copy comes in the next history under another uuid, on a new day with a line
  // that names the day above it (DAY_LINE), and is not shown again.
  const here = [];
  let said; // the last answer drawn, its text
  const known = []; // each text drawn or typed here, `{ type, text }`, in its order
  let started = false;
  let last;
  let model = MODEL_NAME.test(startedOn ?? "") ? startedOn : undefined;
  let tasks; // the run's background commands, as it last named them
  let lost; // the connection is lost: the timer to say so, or `true` once said
  let settleFirst;
  const first = new Promise((resolve, reject) => (settleFirst = { resolve, reject }));
  let endWith;
  const closed = new Promise((resolve) => (endWith = resolve));

  const push = (payload, source = "worker") => {
    const event = { sequence_num: events.length + 1, event_type: payload.type, source, payload: { ...payload, session_id: sessionId }, created_at: new Date().toISOString() };
    events.push(event);
    if (["user", "assistant", "result"].includes(payload.type)) last = payload.type;
    for (const stream of streams) stream.write(`event: client_event\nid: ${event.sequence_num}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const note = (content) => push({ type: "system", subtype: "informational", level: "warning", content, uuid: randomUUID() });
  // The TUI's header (its model and folder) is read from a `system/init` that comes on its live stream; one in a history
  // page is passed over. The shim's own, from the run alone: the box's folder, and the run's model, the one it was started
  // on or as its assistant messages name it. Two of them, since the TUI draws the header again only when the model's name
  // changes, and takes a folder only once it has looked the path up on this machine's disk: named together, a slow lookup
  // left this machine's folder there for good. The folder on the TUI's first stream, the model `folderMs` later, or at the
  // first one seen after that when none was known. A plain name goes RENAME_MS before the model's: 2.1.355 shows the
  // model's 1M spelling (claudeLaunch) and its plain one alike, so the model alone would change no name.
  let header; // undefined before the TUI's first stream, then { settled: the folder has had its time, named: the model is sent }
  const init = (said) => push({ type: "system", subtype: "init", ...said, uuid: randomUUID() });
  let settling;
  let naming;
  const nameModel = () => {
    if (!header?.settled || header.named || !model) return;
    header.named = true;
    init({ model: "Claude" });
    naming = setTimeout(() => init({ model }), RENAME_MS);
  };
  const startHeader = () => {
    header = { settled: false, named: false };
    init({ cwd: "/workspace" });
    settling = setTimeout(() => ((header.settled = true), nameModel()), folderMs);
  };
  // What `/bashes` lists, read from the live stream alone too: each one said takes the place of the last.
  const background = () => push({ type: "system", subtype: "background_tasks_changed", tasks, uuid: randomUUID() });
  const idle = () => push({ type: "result", subtype: "success", is_error: false, duration_ms: 0, duration_api_ms: 0, num_turns: 0, result: "", total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, uuid: randomUUID() });
  // The run reads idle, between turns. A stopped turn (Esc, here or in another terminal) sends no result for the calls it
  // cut, and the TUI would draw them as running for good: each is given one that says it was interrupted. Never at the
  // turn's end alone, nor for a history with no turn open: a call that waited for an approval looks the same there, and it runs.
  const rested = () => {
    if (last !== "result" || !waiting.size) return;
    for (const id of waiting) push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: CUT }] }, tool_result_meta: [{ id, non_execution_kind: "cancelled" }], parent_tool_use_id: null, uuid: randomUUID() });
    waiting.clear();
    idle();
  };
  // The answer the model is writing now, in pieces: the TUI draws them as it does a local session's. The whole message
  // follows and takes their place.
  let writing; // the message and the block the last piece was of, its text so far, and whether Esc was pressed in it
  const streamed = (event) => push({ type: "stream_event", event, parent_tool_use_id: null, uuid: randomUUID() });
  const begun = (id, content) => ({ id, type: "message", role: "assistant", model, content, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } });
  // A turn of the run's has begun, which the TUI may know nothing of: one another terminal, the console or a wake started, or
  // a message it sent as the turn before ended. It shows work, and sends Esc on, from an answer's start on: it is given one.
  const starts = () => {
    last = "starts";
    streamed({ type: "message_start", message: begun(randomUUID(), []) });
  };
  // The messages whose stopped answer is not to be drawn from a history: this terminal saw their turn end, or was given the
  // answer, or something typed here stands below them.
  // `drewCut`: the answers drawn as stopped here since the last turn's end, as far as their pieces came.
  const ended = new Set();
  const drewCut = [];
  /** What stands for a stopped answer: its text, and Claude Code's own words for the stop under it. */
  const drawStopped = (content, names = {}) => {
    push({ type: "assistant", message: begun(content.id, [{ type: "text", text: content.text }]), parent_tool_use_id: null, uuid: randomUUID(), ...names });
    push({ type: "user", message: { role: "user", content: [{ type: "text", text: STOPPED }] }, parent_tool_use_id: null, uuid: randomUUID() });
  };
  const written = () => {
    if (!writing) return;
    const { id, at, text, cut } = writing;
    writing = undefined;
    streamed({ type: "content_block_stop", index: at });
    streamed({ type: "message_stop" });
    if (!cut) return;
    // Stopped here, so the whole message never comes: what the person has read of it stays, as in a local session.
    drewCut.push(text);
    drawStopped({ id, text });
  };
  const write = ({ id, at, text }) => {
    if (typeof id !== "string" || !Number.isSafeInteger(at) || typeof text !== "string" || id === stoppedAt?.id) return;
    if (writing?.id !== id || writing.at !== at) {
      written();
      streamed({ type: "message_start", message: begun(id, []) });
      streamed({ type: "content_block_start", index: at, content_block: { type: "text", text: "" } });
      writing = { id, at, text: "" };
    }
    writing.text += text;
    streamed({ type: "content_block_delta", index: at, delta: { type: "text_delta", text } });
  };
  // The next Esc is of the message that waits behind the turn just stopped. The TUI sends none on until it has seen that
  // turn end, which the run says only once it is over: it is told so at once, and that work goes on. At that end it draws
  // the message that waits. So an answer that is being written is drawn as stopped before it, and no more pieces of it are.
  let stoppedAt; // that answer, its text so far
  const stopsNext = () => {
    stoppedAt = writing ?? stoppedAt;
    written();
    idle();
    works ? starts() : awaitsNext();
  };
  // An Esc the run refused stopped nothing: the turn goes on, or the message `of` waits as before, and the next Esc is of the
  // same one. The TUI says nothing of a refusal, and sends no Esc on until it has seen an end: it is given the words, and one.
  const notStopped = ({ request_id, error }, of) => {
    if (request_id === stopping) stopping = undefined;
    note(typeof error === "string" && error ? printable(error) : "agentrun: the run was not stopped: press Esc again");
    if (of !== undefined) return unbegun.set(of, undefined), stopsNext();
    if (!works && !joined) return;
    const had = writing;
    if (had) had.cut = false;
    written();
    idle();
    starts();
    if (had) write(had); // it is still being written
  };
  /** What is drawn of `shown`: all, but of that answer, where it ended whole all the same, the rest, or nothing. What was
   *  drawn is left out once. */
  const restOf = (shown) => {
    if (shown.type !== "assistant" || shown.message?.id !== stoppedAt?.id || !Array.isArray(shown.message.content)) return shown;
    const had = stoppedAt.text;
    const its = shown.message.content.find((block) => block.type === "text" && block.text.startsWith(had));
    if (its) stoppedAt.text = "";
    const content = shown.message.content.map((block) => (block === its ? { ...block, text: block.text.slice(had.length) } : block)).filter((block) => block.type !== "text" || block.text.trim());
    return content.length ? { ...shown, message: { ...shown.message, content } } : undefined;
  };
  // The stopped turn has ended, and that message's has not begun: the sign of work stays between the two, for `nextMs`.
  const awaitsNext = () => {
    starts();
    clearTimeout(nextLate);
    nextLate = setTimeout(idle, nextMs);
    nextLate.unref();
  };
  // What `message` says, as it is matched: none for a tool's output; DAY_LINE stays in `text`, not in `words`.
  const saidIn = (message) => {
    const text = toolOutput(message) ? "" : textOf(message.message?.content).trim();
    return { text, words: text.replace(DAY_LINE, "") };
  };
  /** Where in `list` (as `here`) the one is that `message` is the copy of, else -1. */
  const copyIn = (list, message) => {
    const { text, words } = saidIn(message);
    return text ? list.findIndex((one) => one.type === message.type && isTextOf(one.text, words)) : -1;
  };
  // What the model's message says of the run, drawn or not: its model, and that the calls before it are done.
  const heard = (message) => {
    if (message?.type !== "assistant") return;
    if (typeof message.message?.model === "string" && MODEL_NAME.test(message.message.model)) {
      model = message.message.model;
      nameModel();
    }
    // The model's next answer: the calls before it are done, those whose result was never sent here too.
    if (message.message?.id !== answer) waiting.clear();
    answer = message.message?.id;
  };
  // One of the run's messages, once: a uuid already served is dropped (a reconnect's history repeats them).
  const serve = (message, isLive = false) => {
    if (!isObject(message) || typeof message.type !== "string" || message.type === "stream_event") return;
    // Of the system messages, the list of background commands goes to the header and a notice from the run (its own words,
    // never the person's) is drawn as one. No other is.
    if (message.type === "system" && message.subtype !== "informational") {
      if (message.subtype !== "background_tasks_changed" || !Array.isArray(message.tasks)) return;
      tasks = message.tasks;
      return header && background();
    }
    if (typeof message.uuid === "string") {
      if (uuids.has(message.uuid)) return;
      uuids.add(message.uuid);
    }
    const { text, words } = saidIn(message);
    // The run goes on past the question: the model says more, or a person's message came.
    if (question && !message.parent_tool_use_id && (message.type === "assistant" || (message.type === "user" && !toolOutput(message)))) question.open = false;
    // One typed here is known since it was sent.
    if (text && !typed.has(message.uuid)) known.push({ type: message.type, text: words });
    const drawn = copyIn(here, message);
    if (drawn >= 0) {
      // Sent as an answer or to an ended run, it comes back under the run's own id.
      const [mine] = here.splice(drawn, 1);
      if (typedAt.has(mine.uuid) && typeof message.uuid === "string") typedAt.set(message.uuid, typedAt.get(mine.uuid));
      return;
    }
    if (text && message.type === "assistant") said = text;
    let shown = shownAs(message, tools);
    if (isLive) {
      if (shown.type === "user" && !toolOutput(shown) && typeof shown.uuid === "string" && !typedAt.has(shown.uuid)) typedAt.set(shown.uuid, timestampMs(shown.timestamp));
      // An answer names the messages it took: the first of them began the turn. One passed over is never named later.
      const named = shown.type === "assistant" && Array.isArray(shown.user_message_uuids) ? shown.user_message_uuids.filter((id) => typedAt.has(id)) : [];
      if (named.length > 0) {
        turnBegan ??= typedAt.get([...typedAt.keys()].find((id) => named.includes(id)));
        const last = [...typedAt.keys()].findLastIndex((id) => named.includes(id));
        for (const id of [...typedAt.keys()].slice(0, last + 1)) typedAt.delete(id), unbegun.delete(id);
        for (const id of named) turnTook.add(id);
      }
      if (shown.type === "result") {
        const now = Date.now();
        const waited = turnBegan === undefined ? 0 : now - Math.max(turnBegan, lastTurnEnd ?? 0);
        if (shown.duration_ms > 0 && waited > shown.duration_ms) shown = { ...shown, duration_ms: waited };
        lastTurnEnd = now;
        // Where no answer named a message, the turn that ended is the one of the history's last.
        for (const id of turnTook.size ? turnTook : [openedBy]) if (id) over.add(id);
        openedBy = undefined;
        turnBegan = undefined;
        turnTook.clear();
      }
    }
    heard(shown);
    if (shown.type === "assistant") {
      if (writing && writing.id === answer) writing.cut = false; // it is whole
      for (const block of blocksOf(shown, "tool_use")) waiting.add(block.id);
    }
    if (shown.type === "user") for (const block of blocksOf(shown, "tool_result")) waiting.delete(block.tool_use_id);
    const rest = stoppedAt ? restOf(shown) : shown;
    if (rest) push(rest, shown.type === "user" && !toolOutput(shown) ? "client" : "worker");
  };

  /** A history's stopped answers this terminal may draw, by the index of the last message of each one's turn: the next
   *  message of a person, or of the run's own, that was not taken into the turn ends it. */
  const stoppedUnder = ({ history, stopped }) => {
    const out = new Map();
    for (const one of Array.isArray(stopped) ? stopped : []) {
      if (!isObject(one) || typeof one.id !== "string" || typeof one.text !== "string" || !one.text.trim() || ended.has(one.id)) continue;
      let at = history.findLastIndex((message) => message?.uuid === one.id);
      if (at < 0) continue;
      const begins = (message) => ((message?.type === "user" && !toolOutput(message)) || (message?.type === "system" && message.subtype === "informational")) && !one.steered?.includes(message.uuid);
      while (at + 1 < history.length && !begins(history[at + 1])) at += 1;
      out.set(at, [...(out.get(at) ?? []), one]);
    }
    return out;
  };

  const onFrame = (data) => {
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject(frame)) return;
    if (Array.isArray(frame.history) || typeof frame.error === "string") {
      if (lost === true) note("agentrun: connected to the run again");
      clearTimeout(lost);
      lost = undefined;
      if (typeof frame.error === "string") return started ? note(frame.error) : settleFirst.reject(new Error(frame.error));
      takesAgain = frame.again === true;
      namesQuestions = frame.questions === true;
      if (frame.open === true && question) question.open = false;
      closePicker();
      // A later history cut at its start is whole here when it begins within what was served: only a gap is said.
      if (frame.truncated === true && !frame.history.some((message) => uuids.has(message?.uuid))) note(started ? "agentrun: more was said while this terminal was away than it can show: here is the latest part" : "agentrun: only the latest part of this run's conversation is shown");
      // The TUI keeps a person's message back until an answer names it, or its turn ends: one answered while the line was
      // cut, typed here or not, would be drawn under that answer.
      let taken = [];
      let lastUser;
      // Where the talk drawn after an end stands in it, the turns up to its last copy are drawn: of what is not yet served
      // there, only the result of a call already drawn is shown. Neither a typed message (it has a uuid) nor an answer drawn
      // `alone` says that what came before it was drawn: a typed one only takes the mark on over what has no words. Typed
      // ones are matched first: the same words are not the talk's.
      let copied = -1;
      const left = [...here].sort((a, b) => !a.uuid - !b.uuid);
      for (const [at, message] of frame.history.entries()) {
        const n = isObject(message) && !uuids.has(message.uuid) ? copyIn(left, message) : -1;
        if (n < 0) continue;
        const [one] = left.splice(n, 1);
        if (one.uuid ? copied >= 0 && frame.history.slice(copied + 1, at).every((between) => !isObject(between) || !saidIn(between).text) : !one.alone) copied = at;
      }
      const cutShort = stoppedUnder(frame);
      if (cutShort.size > 0 && writing) {
        // The stopped answer this terminal is still being given: the history has it whole, and it is drawn from there.
        if ([...cutShort.values()].flat().some((one) => one.text.startsWith(writing.text))) writing.cut = false;
        written();
      }
      for (const [at, message] of frame.history.entries()) {
        const text = message?.type === "user" && !toolOutput(message);
        if (text) lastUser = message;
        if (text && started && typeof message.uuid === "string") taken.push(message.uuid);
        const names = message?.type === "assistant" && taken.length > 0;
        const ids = taken;
        if (names) taken = [];
        if (at <= copied && isObject(message) && !uuids.has(message.uuid)) {
          heard(message);
          if (copyIn(here, message) < 0 && message.subtype !== "background_tasks_changed" && !blocksOf(message, "tool_result").some((block) => tools.has(block.tool_use_id))) {
            if (typeof message.uuid === "string") uuids.add(message.uuid);
            continue;
          }
        }
        serve(names ? { ...message, user_message_uuid: ids.at(-1), user_message_uuids: ids } : message);
        for (const one of cutShort.get(at) ?? []) {
          ended.add(one.id);
          // Drawn already: as stopped here, or as the run's answer after an end. With what follows its turn on the screen,
          // it has no place left.
          const drawn = drewCut.findIndex((had) => one.text.startsWith(had));
          if (drawn >= 0) {
            drewCut.splice(drawn, 1);
            continue;
          }
          if (copyIn(here, { type: "assistant", message: { content: [{ type: "text", text: one.text }] } }) >= 0 || uuids.has(frame.history[at + 1]?.uuid)) continue;
          const under = taken.splice(0);
          drawStopped({ id: randomUUID(), text: one.text }, under.length > 0 ? { user_message_uuid: under.at(-1), user_message_uuids: under } : {});
          known.push({ type: "assistant", text: one.text.trim() });
        }
      }
      // Words drawn after an end and not in this history (the latest part alone) are in no later one: what comes with the same
      // words is new.
      here.splice(0, Infinity, ...here.filter((one) => one.uuid));
      // Of an answer cut with the line no more pieces come: it is in the history, or comes whole.
      written();
      if (frame.open === false && last !== "result") idle();
      // With no turn open and none to come there is nothing left to stop.
      if (escLost && (frame.open === true || escLost.waits)) note(ESC_LOST);
      // The TUI sends no other on until it has seen the turn end that it pressed the first in.
      if (escLost && frame.open === true) idle(), starts();
      escLost = undefined;
      // Still in the turn it was in when the connection was lost: that one began when it did.
      const same = frame.open === true && turnBegan !== undefined && (!lastUser || turnTook.has(lastUser.uuid));
      if (!same) {
        // With the last message's turn over, the one now open began with a message that is still to come: the answer that
        // names it says when.
        openedBy = frame.open === true && !over.has(lastUser?.uuid) ? lastUser?.uuid : undefined;
        turnBegan = openedBy ? (typedAt.get(openedBy) ?? timestampMs(lastUser.timestamp)) : undefined;
        turnTook.clear();
      }
      if (frame.open === false && lastUser?.uuid) over.add(lastUser.uuid);
      joined = frame.open === true;
      started = true;
      paused = false;
      atCap = away = unsure = undefined;
      resumeWaiting();
      return settleFirst.resolve();
    }
    if (isObject(frame.message)) {
      // Before the result: a stream's event after it would set the spinner going again.
      if (frame.message.type === "result") written(), (works = joined = false), escs.delete(stopping), (stopping = undefined), clearTimeout(nextLate);
      // A turn that ends in front of this terminal: what a history says of its stop later is nothing new to it.
      if (frame.message.type === "result") {
        for (const id of uuids) if (!unbegun.has(id)) ended.add(id);
        drewCut.length = 0;
      }
      serve(frame.message, true);
      const { response } = frame.message;
      if (frame.message.type === "control_response" && escs.delete(response?.request_id)) {
        const [of] = [...unbegun].find(([, esc]) => esc === response.request_id) ?? [];
        if (response.subtype === "error") notStopped(response, of);
        else unbegun.delete(of);
      }
      if (writing && frame.message.message?.id === writing.id) written();
      if (frame.message.type === "result" && stopped && nextUp() !== undefined) awaitsNext();
      return;
    }
    // The session is held on a question: said as at a parked run, once, however often it is told.
    if (isObject(frame.question)) {
      const { text, asked_at: at } = frame.question;
      if (typeof text !== "string" || typeof at !== "string" || at === answered) return;
      if (question?.at !== at) {
        question = { at, typed: typings, words: questionWords(printable(text).slice(0, 500)) };
        note(`agentrun: ${question.words}`), idle();
      }
      question.open = true;
      return;
    }
    if (isObject(frame.live)) {
      // Unlike a message, never sent again after a history: the turn works now.
      if (!works && !joined) {
        clearTimeout(nextLate);
        stopped = false;
        unbegun.delete(nextUp());
      }
      works = true;
      if (question) question.open = false;
      joined = false;
      return frame.live.starts === true ? starts() : write(frame.live);
    }
    if (typeof frame.ack === "string") acks.get(frame.ack)?.(frame);
  };

  // The run paused: said once, and nothing dials until a person or a message wakes it. Whether a person asked.
  const pausedHere = () => {
    escLost = undefined;
    paused = true;
    // A lost connection not yet said: nothing is lost in a pause, and nothing says so after the paused words.
    clearTimeout(lost);
    lost = undefined;
    note(`agentrun: the run is ${PAUSED_WORDS} So does your next message here.`);
    // A turn typed while the line was cut wakes it.
    return live.length ? true : untilWoken();
  };

  // The run is past the question the picker shows, or a session is up: it goes away, and what is still picked in it is dropped.
  const closePicker = () => {
    if (!picker) return;
    push({ type: "control_cancel_request", request_id: picker.request });
    picker = undefined;
  };
  const openPicker = ({ id }, questions) => {
    picker = { request: `agentrun-question-${randomUUID()}`, id, questions };
    push({ type: "control_request", request_id: picker.request, request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: `toolu_${randomUUID().replaceAll("-", "")}`, input: { questions }, requires_user_interaction: true } });
  };
  // What came back from it. Closed with Esc, or sent with nothing picked, the question is said in words, as one without
  // choices is, and the next message typed is its answer. So it is when the answer did not go in.
  const pickedHere = async (response) => {
    if (!picker || response?.request_id !== picker.request) return;
    const { id, questions } = picker;
    picker = undefined;
    const given = response.subtype === "success" && response.response?.behavior === "allow" ? response.response.updatedInput : undefined;
    const answers = pickedAnswers(questions, given ?? {});
    const words = answers.map(({ picked = [], text }) => [...picked, ...(text ? [text] : [])].join(", ")).join("; ");
    const refusal = answers.length ? await sayAway({ type: "user", uuid: randomUUID(), message: { role: "user", content: words }, answers }) : undefined;
    if (shut || (answers.length && !refusal)) return;
    if (refusal) note(refusal);
    // No answer came: the picker opens again, and the same pick goes under the same key.
    if (refusal && unsure?.to === id) return;
    inWords = id;
    if (away?.asks && away.id === id) note(`agentrun: ${away.words}`);
    idle();
  };

  // No session, and the run goes on or can: said once, and what is typed meanwhile goes in through `post` where that is an
  // answer or goes on with an ended run. Dialed again in a moment; an ended run only once it goes on.
  const awayHere = async (now) => {
    escLost = undefined; // the turn it was of is over
    clearTimeout(lost);
    if (lost !== true) lost = undefined;
    const asks = now.asks !== undefined && now.id !== answered;
    const over = now.ended === "stopped" ? "was stopped from outside this terminal" : "ended while this terminal was away";
    // A read that got no answer says nothing new: the question stands as it was said, its picker open, half filled maybe.
    if (now.unread && away?.asks && away.at !== undefined) return void (await new Promise((resolve) => setTimeout(resolve, awayMs)));
    const picks = asks && now.at !== undefined && now.id !== inWords ? pickable(now.questions) : undefined;
    if (picker && (!asks || picker.id !== now.id)) closePicker();
    const words = asks ? questionWords(now.asks) : now.ended ? `the run ${over}. Its conversation is kept, and your next message here goes on with it.` : now.waits && `the run ${now.waits}`;
    // A later end than the one said: the run went on and ended again before this terminal joined it. Said as well.
    const again = Boolean(now.end && away?.end && now.end !== away.end);
    const isOne = (one, { type, text }) => one.type === type && isTextOf(one.text, text);
    // The last answer as the run's read has it (without the spaces around it): whole, where the timeline has its start. One
    // the talk goes on after (a message that has no answer) is an older one, in its place already.
    const talk = [...((now.ended && now.talk) || [])];
    const answer = now.ended && now.answer?.trim() && { type: "assistant", text: now.answer.trim() };
    const inTalk = answer && talk.findLastIndex((one) => isOne(one, answer));
    if (answer && talk.at(-1)?.type === "assistant" && (inTalk < 0 || inTalk === talk.length - 1)) talk.splice(-1, 1, answer);
    // What was said in it meanwhile: all after the last message of a person known here and the answers drawn after that one.
    // When this terminal knows messages and none of those, it can't tell what is new: of the talk none is drawn.
    const at = talk.findLastIndex((one) => one.type === "user" && known.some((had) => isOne(one, had)));
    const placed = talk.length > 0 && (at >= 0 || !known.some((had) => had.type === "user"));
    const missed = placed ? talk.slice(at + 1) : [];
    let had = at < 0 ? -1 : known.findLastIndex((had) => isOne(talk[at], had));
    while (missed[0]?.type === "assistant" && (had = known.findIndex((one, n) => n > had && isOne(missed[0], one))) >= 0) missed.shift();
    // An answer the talk does not hold comes after all of it.
    if (answer && (placed ? inTalk < 0 && talk.at(-1).type === "user" && (missed.length > 0 || answer.text !== said) : again || answer.text !== said)) missed.push(answer);
    // What is drawn now is never taken for the copy of something drawn before. An answer names what was typed here and
    // what came before it, so that each of those is drawn above it.
    const before = here.splice(0);
    const above = [...typed.keys()];
    for (const { type, text } of missed) {
      const uuid = randomUUID();
      if (type === "user") serve({ type, uuid, message: { role: type, content: text } }), above.push(uuid);
      else serve({ type, message: { id: randomUUID(), role: type, content: [{ type: "text", text }] }, uuid, user_message_uuids: [...above] });
    }
    // An answer the talk could not be placed for is drawn alone.
    here.push(...before, ...(placed ? missed : missed.map((one) => ({ ...one, alone: true }))));
    if (picks) {
      if (!picker) idle(), openPicker(now, picks);
    } else if (words && (again || words !== away?.words)) {
      // One its held session already told here is not said again.
      if (!(asks && now.at && now.at === question?.at)) note(`agentrun: ${words}`);
      idle();
    }
    if (asks && now.at) question = { ...(question?.at === now.at ? question : { at: now.at, typed: typings, words }), open: true };
    away = { ...now, end: now.end ?? away?.end, asks, words };
    // Paused before, and gone on without this terminal: what was typed for the wake is answered by what the run is now.
    paused = false;
    if (words) resumeWaiting();
    await (now.ended ? untilWoken() : new Promise((resolve) => setTimeout(resolve, awayMs)));
  };

  const dial = async () => {
    let asked = false;
    let tries = 0; // wake retries since the last session
    while (!shut) {
      let ws;
      try {
        ws = await attach({ wake: asked });
      } catch (error) {
        const now = error.status === 404 && started && !shut ? await state().catch(() => ({ unread: true })) : { over: true };
        if (shut) return;
        const why = now.over || now.asks !== undefined || now.ended || now.waits;
        if (paused && !why) {
          // Not up yet (a woken run still waiting for a runner), or woken straight to its cap: paused still.
          const waits = now.cap;
          if (waits && waits !== atCap) note(`agentrun: the run ${waits}`);
          atCap = waits;
          // A turn that waits for the wake is answered now: no session comes before the cap is raised.
          if (atCap) resumeWaiting();
          // A stale wake can find the run still paused. Otherwise retry while the session starts,
          // or at once for a turn typed here. Only a waiting turn asks to wake the run.
          if (live.length || (!now.paused && !waits)) {
            await Promise.race([untilWoken(), new Promise((resolve) => setTimeout(resolve, Math.min(awayMs * 2 ** tries++, 60_000)).unref())]);
            asked = live.length > 0;
            continue;
          }
          asked = await untilWoken();
          continue;
        }
        if (now.paused) {
          asked = await pausedHere();
          continue;
        }
        if (!now.over && !now.cap) {
          await awayHere(now);
          asked = false;
          continue;
        }
        clearTimeout(lost);
        settleFirst.reject(error);
        return endWith({ error });
      }
      // Closed here while it dialed: the new socket goes too, and nothing holds the CLI open.
      if (shut) return void ws.close(1000);
      socket = ws;
      tries = 0;
      // A line that dies without a word sends no close for many minutes. Once this socket has pinged, silence for `silentMs`
      // (the clock jumping in a sleep counts) is a lost line: the socket is left, and nothing it says after is heard.
      let heard = Date.now();
      let pinged = false;
      let left = false;
      let watch;
      ws.addEventListener("message", (event) => {
        if (!left && typeof event.data === "string") onFrame(event.data);
      });
      // Bytes, not whole messages: a long one still coming in holds the pings behind it, and is no silence.
      ws.addEventListener("data", () => (heard = Date.now()));
      ws.addEventListener("ping", () => (pinged = true));
      ws.addEventListener("error", () => {});
      const { code, reason } = await new Promise((resolve) => {
        ws.addEventListener("close", (event) => left || resolve({ code: event.code, reason: event.reason }));
        watch = setInterval(() => {
          if (!pinged || Date.now() - heard < silentMs) return;
          left = true;
          resolve({ code: 1006, reason: "" });
          try {
            ws.close(1001);
          } catch {
            // Already gone.
          }
        }, Math.max(1, silentMs / 4));
        watch.unref();
      });
      clearInterval(watch);
      socket = undefined;
      works = false;
      stopping = undefined;
      joined = stopped = false;
      const unanswered = escs.size > 0 ? { waits: unbegun.size > 0 } : escLost;
      escLost = undefined;
      unbegun.clear();
      escs.clear();
      clearTimeout(nextLate);
      for (const settle of acks.values()) settle({ lost: REDIAL.has(code), error: { message: LOST_WORDS } });
      takesAgain = false;
      if (shut) return;
      asked = false;
      if (started && code === RUN_PAUSED.code && reason === RUN_PAUSED.reason) {
        asked = await pausedHere();
        continue;
      }
      // The close can come before the run's record says the end: dialed again then, and read again.
      const now = started && reason === "the run ended" ? await state().catch(() => ({ unread: true })) : { over: true };
      if (!now.over) {
        await awayHere(now);
        continue;
      }
      if (!started || !REDIAL.has(code)) {
        settleFirst.reject(new Error(reason || `agentrun: the run's attach closed (${code})`));
        return endWith({ code, reason });
      }
      escLost = unanswered;
      if (unanswered && writing) writing.cut = false; // nothing says that it was stopped there
      lost ??= setTimeout(() => ((lost = true), note("agentrun: the connection to the run was lost: reconnecting")), quietMs);
      await new Promise((resolve) => setTimeout(resolve, redialMs));
    }
  };
  const sendFrame = (frame) => socket?.readyState === 1 && (socket.send(JSON.stringify(frame)), true);

  // One posted event, forwarded to the run. A `user` turn is answered once the run's door took it (its ack), or refused
  // with the run's words: what take returns. Never echoed back: the TUI drew it, and the run's own copy comes under the
  // same uuid.
  const take = async (payload) => {
    if (payload.type === "control_request") {
      let cutBefore;
      if (payload.request?.subtype === "interrupt") {
        typings += 1;
        // Before the first send, Esc can settle the waiting POST here. A retry may already be at the run.
        const at = live.findIndex((one) => one.unsent);
        if (at !== -1) {
          const [{ resolve }] = live.splice(at, 1);
          resolve("agentrun: your message was not sent: you stopped it before the run was back");
          push({ type: "control_response", response: { subtype: "success", request_id: payload.request_id } });
          return undefined;
        }
        // Each is of one thing: the turn, then the messages behind it one by one.
        const of = (works || joined) && !stopping ? undefined : nextUp();
        if (of !== undefined) unbegun.set(of, payload.request_id);
        if (works || joined) stopping ??= payload.request_id;
        cutBefore = writing?.cut;
        if (writing) writing.cut = true;
        // A server that never says when a turn begins says nothing of what waits behind one either.
        stopped ||= works;
        if (stopped && nextUp() !== undefined) stopsNext();
        escs.add(payload.request_id);
      }
      if (payload.request?.subtype === "get_session_cost") {
        push({ type: "control_response", response: { subtype: "error", request_id: payload.request_id, error: `agentrun: see the run's cost with \`agentrun runs get ${runId}\`` } });
        return undefined;
      }
      if (payload.request?.subtype === "apply_flag_settings" && payload.request.settings?.effortLevel !== undefined) note(EFFORT_KEPT);
      if (!sendFrame({ event: payload })) {
        escs.delete(payload.request_id);
        const waits = away?.words ?? (paused ? `the run is ${PAUSED_WORDS}` : undefined);
        if (payload.request?.subtype === "interrupt" && !waits) {
          escLost ??= { waits: false };
          if (writing) writing.cut = cutBefore; // it went nowhere, so it cut nothing
        }
        push({ type: "control_response", response: { subtype: "error", request_id: payload.request_id, error: `agentrun: ${waits ? `this works once the run goes on: ${waits}` : "not connected to the run"}` } });
      }
      return undefined;
    }
    if (payload.type === "control_response") {
      if (String(payload.response?.request_id).startsWith("agentrun-question-")) return void pickedHere(payload.response);
      return void sendFrame({ event: payload });
    }
    if (payload.type !== "user") return undefined;
    // The TUI draws it below all that is on the screen: an answer stopped in a turn up there has no place left.
    for (const id of [...uuids, ...typed.keys()]) ended.add(id);
    if (CLEARS.test(textOf(payload.message?.content).trim())) return CLEAR_REFUSAL;
    // Before anything wakes or reaches the run.
    if (Array.isArray(payload.message?.content) && payload.message.content.some((block) => block?.type !== "text")) return TEXT_ONLY;
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_EVENT) return "agentrun: too large to send";
    const mine = (typings += 1);
    // It answers the question on the screen as it was typed, and no message after it does.
    marks.set(payload, { at: question?.open ? question.at : null, mine });
    if (question) question.open = false;
    if (typeof payload.uuid === "string") typedAt.set(payload.uuid, Date.now());
    const by = Date.now() + holdMs;
    return keeping ? answeredBy(behind(payload, mine, by), by) : turn(payload, mine, by);
  };
  // A turn typed while a message is kept goes in after it, or not at all.
  const behind = async (payload, mine, by) => {
    held.set(payload, firstWords(payload.message?.content));
    while (keeping) await keeping;
    if (shut) return "agentrun: closed";
    held.delete(payload);
    return mine <= givenBack ? BEHIND_WORDS : turn(payload, mine, by);
  };
  // What the TUI waits for: `handed`'s words, or, past `by`, nothing: the turn is answered, and a refusal is said then.
  const answeredBy = async (handed, by, late) => {
    let timer;
    const answer = await Promise.race([handed, new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, by - Date.now()), LATE)))]);
    clearTimeout(timer);
    if (answer !== LATE) return answer;
    late?.();
    void handed.then((refusal) => refusal && !shut && (note(refusal), idle()));
    return undefined;
  };
  const turn = async (payload, mine, by) => {
    if (away?.words) return answeredBy(sayAway(payload), by);
    const now = !live.length && !paused && socket?.readyState === 1;
    const sent = now ? await hand(payload) : undefined;
    if (now && !sent?.lost && !sent?.next) return sent;
    // A woken run, or one whose line was cut, can take longer to come back than the TUI waits for this answer: after 30 s
    // it says that the message was not delivered. So past `holdMs` the turn is answered, goes in once the run is back, and
    // a refusal is said as a notice, with the TUI's wait for a reply ended.
    if (sent?.next) ending.add(payload);
    const handed = goesIn(payload, mine, now && !sent.next);
    if (paused) wake?.(true);
    return answeredBy(handed, by, () => held.has(payload) && !keeping && note(`agentrun: ${ending.has(payload) ? "the run is ending: your message goes to it as its next one" : `the run is still ${paused ? "waking" : "out of reach"}: your message goes in as soon as it is back`}. Keep this terminal open until then.`));
  };
  // A turn that waits until the run is back, or is read as ended, asking or at its cap. `again`: it was sent and a closing
  // connection took the answer, so it goes once more under its id, and only if nothing was typed since `mine`.
  const goesIn = async (payload, mine, again) => {
    let busy;
    for (let tries = 0; ; ) {
      // Not named by `unsent` once it was sent: the run may have it.
      held.set(payload, again ? undefined : firstWords(payload.message?.content));
      if (busy !== undefined) await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(busy, redialMs * 2 ** tries++), 60_000)).unref());
      // `takesAgain` false: the line closed during that wait, and the next history says whether it may still go.
      const late = () => ending.has(payload) && stands !== undefined && stands === socket && !paused && !away;
      if ((busy === undefined || !takesAgain) && !late()) {
        do {
          const refusal = await new Promise((resolve) => {
            const entry = { resolve, unsent: !again && !ending.has(payload) };
            live.push(entry);
            // An end can take its time (a last save, a computer its owner still holds), the line up meanwhile.
            if (ending.has(payload)) setTimeout(() => {
              if (!live.includes(entry) || paused || away || socket?.readyState !== 1) return;
              stands = socket;
              resumeWaiting();
            }, endingMs).unref();
          });
          if (refusal) {
            held.delete(payload);
            typedAt.delete(payload.uuid);
            if (question && marks.get(payload)?.at === question.at) question.open = true;
            return refusal;
          }
        } while (!shut && !paused && away && !away.words);
      }
      while (keeping) await keeping;
      if (shut) return "agentrun: closed";
      // One typed before it is on its way to the ended run: what comes of that decides where this one goes.
      if (away && !away.words && !away.ended) continue;
      held.delete(payload);
      if (again && (paused || away || !takesAgain || typings !== mine)) return LOST_WORDS;
      if (mine <= givenBack) return BEHIND_WORDS;
      if (paused) return `agentrun: the run ${atCap}`;
      if (away) return sayAway(payload, true);
      if (late()) return sayEnding(payload);
      const answer = await hand(payload, again);
      if (answer?.lost) (again = true), (busy = undefined);
      else if (answer?.next) ending.add(payload), (busy = undefined);
      else if (answer?.busy !== undefined) busy = answer.busy;
      else return answer;
    }
  };
  // A turn a run that is ending refused, its line still up `endingMs` later: sent to the run as its next message, once, and
  // what came of it is said. The run may take it and go on with it only after its end. One at a time, in the order they
  // were typed: those behind one that does not go in do not go either.
  const sayEnding = async (payload) => {
    const text = textOf(payload.message?.content);
    const again = unsure?.text === text && unsure.to === undefined;
    const key = again ? unsure.key : payload.uuid;
    held.set(payload, again ? undefined : firstWords(payload.message?.content));
    let settle;
    keeping = new Promise((resolve) => (settle = () => ((keeping = undefined), resolve())));
    const { id, moved, asks, refused, unsure: lostAnswer } = await post(text, key, {});
    held.delete(payload);
    if (moved || refused) givenBack = typings;
    // Its line closed meanwhile and the end was read: the run goes on with this message, and what was typed after it waits
    // for that session.
    else if (away?.ended) (away = { end: away.end }), wake?.(false);
    // Refused as past what it was written for, its end read meanwhile: the run is read again.
    if (moved && away?.ended) wake?.(false);
    setImmediate(settle); // once this one's words are said
    if (!moved) unsure = lostAnswer ? { text, key, to: undefined } : undefined;
    if (moved || refused) return `agentrun: ${refused ?? (asks ? ASKS_NOW : "your message was not sent: the run has gone on meanwhile. See where it is now, then send it again")}`;
    if (id) typed.set(id, firstWords(payload.message?.content));
    known.push({ type: "user", text: text.trim() });
    here.push({ type: "user", text: text.trim(), uuid: payload.uuid });
    if (socket?.readyState === 1 && !away) note("agentrun: the run is still ending. Your message is in, and goes on once the run has stopped; a computer that is held has to be released first.");
    return undefined;
  };
  // A turn typed while the run has no session: its answer to the run's question (never one typed `before` it was shown), or
  // the message an ended run goes on with. One that waited answers only the question it was typed for.
  const sayAway = async (payload, before = false) => {
    const was = away;
    const typedFor = was.asks && was.at && marks.get(payload)?.at === was.at;
    if (before ? !was.ended && !typedFor : !was.asks && !was.ended) return `agentrun: your message was not sent: ${was.words}`;
    const { answers } = payload; // picked in the picker: sent as the choices they are, and drawn from the run's own copy
    const text = answers ? JSON.stringify(answers) : textOf(payload.message?.content);
    // Meant for the terminal, never an answer or a message. While a session is up the run's own door says so.
    const [command] = (!answers && /^\/(?:mcp|agents|compact(?: .+)?)$/.exec(text.trim())) || [];
    if (command) return `agentrun: ${command.split(" ")[0]} does nothing here. Nothing was sent`;
    away = { end: was.end };
    answered = was.id;
    if (question) question.open = false; // picked in the picker, it did not go through `take`
    // One whose answer was lost goes again under its key, to the same question or end alone.
    const again = unsure?.text === text && unsure.to === was.id;
    const key = again ? unsure.key : payload.uuid;
    // The server refuses an answer to a question the run is past, but takes a message after an end whatever the run does
    // by now, its next question's answer too. So the run is read once more first.
    const send = async () => {
      const now = was.at ? was : await state().catch(() => ({}));
      return now.id === was.id && now.ended === was.ended ? post(answers ? { answers } : text, key, was) : { moved: true };
    };
    let sent = await send();
    let settle;
    // Not yet: kept for the wait the server names, then sent once more.
    if (sent.ms) {
      keeping = new Promise((resolve) => (settle = resolve));
      doubted = again ? firstWords(payload.message?.content) : undefined;
      held.set(payload, again ? undefined : firstWords(payload.message?.content));
      away = { ended: was.ended, end: was.end, movedAt: was.movedAt };
      note(`agentrun: ${sent.refused} ${sent.sentence}`);
      await new Promise((resolve) => setTimeout(resolve, sent.ms).unref());
      if (shut) return "agentrun: closed";
      held.delete(payload);
      doubted = undefined;
      sent = await send();
    }
    const { id, moved, unsure: lostAnswer } = sent;
    const refused = (settle && sent.words) || sent.refused;
    if (moved || refused) givenBack = typings;
    if (settle) (keeping = undefined), settle();
    // One sent again keeps its key past a refusal for now (`about`), which says nothing of the first try.
    if (!moved) unsure = lostAnswer || (again && sent.about) ? { text, key, to: was.id } : undefined;
    if (moved || refused) {
      // The question or the end stands as before, unless a session came meanwhile, or the run is past it: read again then.
      if (moved) wake?.(false);
      else if (away) away = was;
      answered = undefined;
      // Not taken, its question stands for the next message, unless the run is past it.
      if (!moved && was.at && question?.at === was.at) question.open = true;
      resumeWaiting();
      return `agentrun: ${refused ?? (sent.asks ? ASKS_NOW : `your message was not sent${again ? " a second time: the run has gone on meanwhile, maybe with it" : ": the run has gone on meanwhile, or could not be read"}. See where it is now, then send it again`)}`;
    }
    if (id) typed.set(id, firstWords(payload.message?.content));
    if (!answers) {
      known.push({ type: "user", text: text.trim() });
      here.push({ type: "user", text: text.trim(), uuid: payload.uuid });
    }
    wake?.(false);
    return undefined;
  };
  // A turn handed to the run: undefined once its door took it; `{ lost }` when it may go once more; `{ next }` when the run
  // ended before it; `{ busy }` when this second sending is to wait that long; else why not.
  const hand = async (payload, again = false) => {
    const mark = marks.get(payload);
    // Typed before the question now on the screen was shown: never its answer.
    if (!again && question?.open && mark && mark.mine <= question.typed) return `agentrun: your message was not sent: ${question.words}`;
    const ack = ACK_ID();
    // The server it goes to must know it by its id too: else a second sending could be written twice.
    const takes = takesAgain && UUID.test(payload.uuid);
    // Kept before it is sent: one whose answer is lost may still have reached the run, and be refused there.
    if (typeof payload.uuid === "string") {
      typed.set(payload.uuid, firstWords(payload.message?.content));
      // One sent again that the run's history has by now waits for no turn: its own is the one under way.
      if (!(again && uuids.has(payload.uuid))) unbegun.set(payload.uuid, undefined);
    }
    known.push({ type: "user", text: textOf(payload.message?.content).trim() });
    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ error: { message: "agentrun: the run did not answer in time; it may still take this message" } }), ackMs);
      acks.set(ack, (frame) => (clearTimeout(timer), resolve(frame)));
      if (!sendFrame({ event: payload, ack, ...(again ? { again } : {}), ...(namesQuestions && mark ? { question_asked_at: mark.at } : {}) })) acks.get(ack)({ error: { message: "agentrun: not connected to the run: send it again in a moment" } });
    });
    acks.delete(ack);
    if (answer.error) unbegun.delete(payload.uuid);
    if (answer.lost && takes) return { lost: true };
    // Not taken, its question stands for the next message, unless the run says it is past it.
    const details = answer.error?.data?.error?.details;
    if (answer.error && mark?.at && question?.at === mark.at && !(details?.reason === "question_not_pending" && details.question_asked_at !== mark.at)) question.open = true;
    // Not written: the run ended first, and only its host starts its next turn. Once the line has closed it goes that way.
    if (!again && answer.error?.data?.error?.details?.reason === "mode_not_expected") return { next: true };
    if (answer.error && again) return BUSY.has(answer.error.data?.error?.code) ? { busy: answer.error.data.error.retry_after_ms ?? 0 } : LOST_WORDS;
    if (answer.error) return typeof answer.error.message === "string" && answer.error.message ? printable(answer.error.message) : "agentrun: the run refused the message";
    if (mark?.at) answered = mark.at;
    if (typeof payload.uuid === "string") uuids.add(payload.uuid);
    return undefined;
  };

  // What to say of the messages the run refused after it had them (`refused`: the run read's `refused_messages`): a line for
  // each one typed here, once, in the run's own words, since only those say whether it may have started. An id not typed
  // here is another client's message, or one an older server names otherwise: nothing is said. Words alone: nothing is sent.
  const refusedHere = (refused) => {
    const lines = [];
    for (const one of Array.isArray(refused) ? refused : []) {
      const reason = typeof one?.reason === "string" ? printable(one.reason) : "";
      if (!reason || !typed.has(one.message_id) || told.has(one.message_id)) continue;
      told.add(one.message_id);
      lines.push(`your message "${typed.get(one.message_id)}": ${reason}`);
    }
    return lines;
  };

  const json = (res, code, body) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  // The TUI prints a refused POST's message on its own line, after "Couldn't send your message" and before the HTTP
  // status. It keeps the prompt on screen and its view as it was (a `/clear` answered 200 wipes the view).
  const refused = (res, code, message) => json(res, code, { type: "error", error: { type: "invalid_request_error", message } });
  const notFound = (res) => json(res, 404, { type: "error", error: { type: "not_found_error", message: "agentrun: not served here" } });
  const session = () => ({ id: sessionId, title: `AgentRun run ${runId}`, status: "active", worker_status: last === "result" ? "idle" : "running", connection_status: "connected", environment_id: "env_agentrun", environment_kind: "anthropic_cloud", created_at: events[0]?.created_at ?? new Date().toISOString(), last_event_at: events.at(-1)?.created_at ?? new Date().toISOString(), config: { sources: [], outcomes: null, ...(model ? { model } : {}) }, external_metadata: {}, tags: [] });
  const ownSession = sessionIdOf(runId).slice("session_".length);
  // Where a page of the session ends, as an index in `events`. The TUI draws a call that a page leaves with no result as
  // lost, and no turn as running, so its Esc stops nothing: while a turn runs, a page ends before the first call still
  // running, and before each call whose result came after that one. The stream goes on from there.
  const pageEnd = () => {
    const callsOf = (event) => (event.event_type === "assistant" ? blocksOf(event.payload, "tool_use").map((block) => block.id) : []);
    let end = last !== "result" && waiting.size ? events.findIndex((event) => callsOf(event).some((id) => waiting.has(id))) : -1;
    if (end < 0) return events.length;
    const resultsIn = (from, to) => events.slice(from, to).flatMap((event) => blocksOf(event.payload, "tool_result").map((block) => block.tool_use_id));
    const after = new Set(resultsIn(end));
    for (let at = end - 1; at >= 0; at--) {
      if (!callsOf(events[at]).some((id) => after.has(id))) continue;
      for (const id of resultsIn(at, end)) after.add(id);
      end = at;
    }
    return end;
  };
  const page = (url) => {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 1000);
    const cursor = Number(url.searchParams.get("cursor"));
    const desc = url.searchParams.get("sort_order") === "desc";
    // An answer's pieces are for the stream alone: a page has it whole.
    const kept = events.slice(0, pageEnd()).filter((event) => event.event_type !== "stream_event");
    const from = desc ? kept.filter((event) => !cursor || event.sequence_num < cursor).reverse() : kept.filter((event) => !cursor || event.sequence_num > cursor);
    const data = from.slice(0, limit);
    const more = from.length > limit;
    return { data, has_more: more, next_cursor: more ? String(data.at(-1).sequence_num) : null, first_id: data[0] ? String(data[0].sequence_num) : null, last_id: data.at(-1) ? String(data.at(-1).sequence_num) : null };
  };
  const stream = (req, res, url) => {
    // A stream opened again on its first URL names in Last-Event-ID the last event it had: the later of the two is where it is.
    const from = Math.max(Number(url.searchParams.get("from_sequence_num")) || 0, Number(req.headers["last-event-id"]) || 0);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const event of events) if (event.sequence_num > from) res.write(`event: client_event\nid: ${event.sequence_num}\ndata: ${JSON.stringify(event)}\n\n`);
    res.write(`event: session_update\ndata: ${JSON.stringify({ connection_status: "connected" })}\n\n`);
    streams.add(res);
    if (!header) {
      startHeader();
      if (tasks) background();
    }
    const beat = setInterval(() => res.write(": keepalive\n\n"), keepaliveMs);
    res.on("close", () => (streams.delete(res), clearInterval(beat)));
  };

  // Whether the TUI has asked for its session: one that never did showed nobody the run.
  let opened = false;
  const app = (req, res) => {
    const url = new URL(req.url, `https://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    // Never a header, a query or a body: any of them may hold a token.
    log(`${req.method} ${url.host}${path}`);
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => (size += chunk.length) <= MAX_BODY && chunks.push(chunk));
    req.on("end", async () => {
      if (size > MAX_BODY) return refused(res, 413, "agentrun: too large to send");
      const body = () => {
        try {
          return JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return undefined;
        }
      };
      const own = /^\/v1\/code\/sessions\/(?:session|cse)_([A-Za-z0-9_]+)(\/.*)?$/.exec(path);
      if (own) {
        if (own[1] !== ownSession) return notFound(res);
        const rest = own[2] ?? "";
        opened = true;
        if (rest === "" && req.method === "GET") return json(res, 200, { session: session() });
        if (rest === "/events" && req.method === "GET") return json(res, 200, page(url));
        if (rest === "/events/stream" && req.method === "GET") return stream(req, res, url);
        if (rest === "/events" && req.method === "POST") {
          const posted = body()?.events;
          for (const item of Array.isArray(posted) ? posted : []) {
            const payload = isObject(item?.payload) ? item.payload : item;
            const words = isObject(payload) && typeof payload.type === "string" ? await take(payload) : undefined;
            if (words) return refused(res, 422, words);
          }
          return json(res, 200, { results: [{ sequence_num: events.length }] });
        }
        if (["/client/presence", "/ping", "/mark_read"].includes(rest) && req.method === "POST") {
          if (rest === "/client/presence" && body()?.clear === true) setTimeout(() => streams.size === 0 && endWith({ left: true }), LEFT_MS);
          return json(res, 200, {});
        }
        return notFound(res);
      }
      if (path === "/api/hello" || path === "/v1/oauth/hello") return json(res, 200, { message: "hello" });
      if (path === "/api/oauth/profile") return json(res, 200, PROFILE);
      if (path.startsWith("/api/eval/")) return json(res, 200, FEATURES);
      if (path.startsWith("/api/event_logging/")) return json(res, 200, {});
      if (path === "/api/claude_cli/bootstrap") return json(res, 200, {});
      if (path === "/api/claude_code_grove") return json(res, 200, { grove_enabled: false, domain_excluded: true, notice_is_grace_period: false });
      if (path === "/api/claude_code_penguin_mode") return json(res, 200, { enabled: false });
      if (path === "/api/frame/contract/latest") return notFound(res);
      if (/^\/api\/oauth\/organizations\/[^/]+\/referral\/eligibility$/.test(path)) return json(res, 200, { eligible: false });
      if (path === "/api/claude_code/settings") return res.writeHead(204).end();
      if (path === "/api/claude_code/policy_limits") return json(res, 200, { restrictions: {} });
      // The quota probe (max_tokens 1): answered here. A model call of any other kind runs in the run, never here.
      if (path === "/v1/messages" && req.method === "POST" && body()?.max_tokens === 1) return json(res, 200, { id: "msg_agentrun", type: "message", role: "assistant", model: body().model ?? "claude-haiku-4-5", content: [{ type: "text", text: "ok" }], stop_reason: "max_tokens", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
      return notFound(res);
    });
  };

  // TLS for the served hosts, each with a leaf of its own made at its first connection and again before it ends.
  const leaves = new Map();
  const inner = createHttps({
    SNICallback(host, done) {
      const name = String(host).toLowerCase();
      if (!served(name)) return done(new Error("not served"));
      let leaf = leaves.get(name);
      if (!leaf || leaf.until < Date.now()) leaves.set(name, (leaf = { context: createSecureContext(leafFor(ca, name)), until: Date.now() + LEAF_MS / 2 }));
      done(null, leaf.context);
    },
  }, app);
  inner.on("tlsClientError", () => {});
  const proxy = createHttp((req, res) => res.writeHead(403).end());
  const tunnels = new Set();
  proxy.on("connect", (req, sock, head) => {
    sock.on("error", () => {});
    tunnels.add(sock);
    sock.on("close", () => tunnels.delete(sock));
    const given = req.headers["proxy-authorization"];
    if (typeof given !== "string" || !timingSafeEqual(createHash("sha256").update(given).digest(), proxyAuth)) return void sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="agentrun"\r\n\r\n');
    const host = /^([^:/\s]+):443$/.exec(req.url ?? "")?.[1]?.toLowerCase();
    log(`CONNECT ${host && served(host) ? host : "(refused)"}`);
    if (!host || !served(host)) return void sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) sock.unshift(head);
    inner.emit("connection", sock);
  });
  await new Promise((resolve, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address();

  // Claude Code takes its sign of work away as a dialog of its own (/help, /diff) closes, sends Esc on only while that
  // sign stands, and says nothing of the close. So while a turn works (`works`) it is given the sign again: not once Esc
  // asked for a stop, and not while an answer is written, whose pieces show the work.
  const working = setInterval(() => works && !stopping && !writing && starts(), WORK_MS);
  working.unref();
  const close = () => {
    if (shut) return;
    shut = true;
    clearInterval(working);
    clearTimeout(nextLate);
    clearTimeout(lost);
    clearTimeout(settling);
    clearTimeout(naming);
    wake?.(false);
    resumeWaiting();
    for (const settle of acks.values()) settle({ error: { message: "agentrun: closed" } });
    try {
      socket?.close(1000);
    } catch {
      // Already closing.
    }
    for (const res of streams) res.end();
    for (const sock of tunnels) sock.destroy();
    proxy.close();
    inner.close();
    proxy.closeAllConnections();
    endWith({ code: 1000, reason: "closed here" });
  };
  dial();
  const late = setTimeout(() => settleFirst.reject(new Error(`agentrun: the run's conversation was not read within ${Math.round(firstMs / 1000)} s`)), firstMs);
  try {
    await first;
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(late);
  }
  const proxyUrl = new URL(`http://127.0.0.1:${port}`);
  proxyUrl.username = "agentrun";
  proxyUrl.password = secret;
  return { sessionId, port, proxyUrl: proxyUrl.href.replace(/\/$/, ""), caPem: ca.pem, model, close, closed, get opened() { return opened; }, get paused() { return paused || away?.ended !== undefined; }, get ended() { return away?.ended !== undefined; }, get movedAt() { return away?.movedAt; }, woken: () => wake?.(false), rested, get typedHere() { return typed.size > 0; }, get cut() { return last === "result" && waiting.size > 0; }, refusedHere, get unsent() { return [...held.values()].filter((words) => words !== undefined); }, get unsure() { return doubted; }, note };
}

/** The TUI's dummy login: valid at the shim alone, which never checks it. In the env, not a credentials file: on macOS
 *  the TUI reads a file's login from the Keychain instead. */
const DUMMY_TOKEN = "sk-ant-oat01-agentrun-local-shim";
/** What the TUI never inherits: another Claude or Anthropic setting, a proxy or CA of the person's, this CLI's key, code
 *  loaded into its runtime (it is a Bun program: BUN_OPTIONS as NODE_OPTIONS), or DISABLE_TELEMETRY (it turns `--cloud`
 *  off, as QUIET_ENV says). In any case: Windows reads Anthropic_Api_Key as ANTHROPIC_API_KEY. */
const STRIPPED = /^(ANTHROPIC_|CLAUDE)|^(AGENTRUN_API_KEY|AGENTRUN_TOKEN|NODE_EXTRA_CA_CERTS|NODE_OPTIONS|BUN_OPTIONS|DISABLE_TELEMETRY|(HTTPS?|ALL|NO)_PROXY)$/i;

/** Each file in `from` copied into the folder `to`, never over one there: a taken name is tried as `name-2.ext`, then -3.
 *  `{ saved, left }`: the names given in `to`, and the paths of those no copy was made of (`from` itself when it can't be
 *  read, nothing when it is gone). */
function keepFiles(from, to) {
  const saved = [];
  const left = [];
  let files;
  try {
    files = readdirSync(from, { withFileTypes: true }).filter((entry) => entry.isFile());
  } catch (error) {
    return { saved, left: error.code === "ENOENT" ? [] : [from] };
  }
  for (const file of files) {
    const { name, ext } = parse(file.name);
    for (let n = 1, as = file.name; ; as = `${name}-${++n}${ext}`) {
      try {
        copyFileSync(join(from, file.name), join(to, as), constants.COPYFILE_EXCL);
        saved.push(as);
      } catch (error) {
        if (error.code === "EEXIST") continue;
        left.push(join(from, file.name));
      }
      break;
    }
  }
  return { saved, left };
}

/** The efforts the pinned CLI knows: its footer names the one in CLAUDE_CODE_EFFORT_LEVEL. */
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** What the TUI keeps of the person's own Claude Code settings, each with its type: how it looks and how it types. None
 *  runs a command or changes what the run is sent. `tui` is not one: drawn on the main screen, the TUI's sessions list
 *  stays there after /exit. */
const OWN_LOOK = {
  theme: "string", editorMode: "string", viewMode: "string", timeFormat: "string", timeZone: "string", preferredNotifChannel: "string",
  verbose: "boolean", axScreenReader: "boolean", prefersReducedMotion: "boolean", syntaxHighlightingDisabled: "boolean", showTurnDuration: "boolean",
  spinnerTipsEnabled: "boolean", terminalProgressBarEnabled: "boolean", emojiCompletionEnabled: "boolean", autoScrollEnabled: "boolean", wheelScrollAccelerationEnabled: "boolean",
};
/** As OWN_LOOK, for what Claude Code reads from its .claude.json alone. */
const OWN_STATE = { copyOnSelect: "boolean", copyFullResponse: "boolean", externalEditorContext: "boolean" };

/** The person's own look (OWN_LOOK, OWN_STATE), key bindings and custom theme: `{ settings, state, files }`, `files` by
 *  path in the config folder. A value of another type is left out, as Claude Code stops at a dialog for one, and so is a
 *  file that is missing or doesn't parse. A theme neither file names is `auto`, the terminal's own light or dark. */
function ownLook(env) {
  const own = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  const read = (path) => {
    try {
      const text = readFileSync(path, "utf8");
      return { text, value: Object(JSON.parse(text)) };
    } catch {
      return { value: {} };
    }
  };
  const pick = (from, types) => Object.fromEntries(Object.entries(types).filter(([key, type]) => typeof from[key] === type).map(([key]) => [key, from[key]]));
  const state = read(env.CLAUDE_CONFIG_DIR ? join(own, ".claude.json") : `${own}.json`).value;
  const user = read(join(own, "settings.json")).value;
  // An older version kept some of OWN_LOOK in .claude.json: the settings file's goes first, as in Claude Code.
  const settings = { theme: "auto", ...pick(state, OWN_LOOK), ...pick(user, OWN_LOOK) };
  // One at a time, as in Claude Code: a remap to anything but <Esc> takes none of the others with it.
  const remaps = user.vimInsertModeRemaps;
  const supported = Object.entries(typeof remaps === "object" && remaps && !Array.isArray(remaps) ? remaps : {}).filter(([, to]) => to === "<Esc>");
  if (supported.length) settings.vimInsertModeRemaps = Object.fromEntries(supported);
  const theme = /^custom:([^/\\]+)$/.exec(settings.theme)?.[1];
  const paths = ["keybindings.json", ...(theme ? [join("themes", `${theme}.json`)] : [])];
  const files = Object.fromEntries(paths.map((path) => [path, read(join(own, path)).text]));
  return { settings, state: pick(state, OWN_STATE), files };
}

/** How to launch the TUI on `shim`: `{ args, env, cwd, dir, keep(to), cleanup() }` (keep: keepFiles from its working folder). A throwaway folder (0700) with its config
 *  (onboarding done, its empty working folder trusted, the person's own look and keys (ownLook), never their login, hooks
 *  or other settings), its
 *  data, state, cache and temporary files, and the shim's CA certificate, the dummy login, the proxy (every request goes through it), and the quiet list. Inherited
 *  ANTHROPIC_* and CLAUDE_* go. ANTHROPIC_MODEL is the run's model (the shim's), so the header is right as first drawn, in
 *  its 1M spelling: the TUI draws its header again only when the model's name changes, and the shim's init with the plain
 *  name, sent after the one with the box's folder, must change it. CLAUDE_CODE_EFFORT_LEVEL is `effort`, the run's, when the CLI knows it: the
 *  footer names it, else its own default. Its files are written new ("wx"), never over one already there. */
export function claudeLaunch(shim, { env = process.env, effort } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-claude-"));
  const config = join(dir, "config");
  mkdirSync(config, { mode: 0o700 });
  mkdirSync(join(dir, "work"), { mode: 0o700 });
  const work = realpathSync(join(dir, "work"));
  // The account is PROFILE's: with a token from the env, `--cloud` reads its organization from here alone.
  const oauthAccount = { accountUuid: PROFILE.account.uuid, emailAddress: PROFILE.account.email, organizationUuid: PROFILE.organization.uuid, organizationName: PROFILE.organization.name };
  const look = ownLook(env);
  const state = { ...look.state, hasCompletedOnboarding: true, autoUpdates: false, hasSeenTasksHint: true, hasIdeOnboardingBeenShown: { vscode: true }, hasIdeAutoConnectDialogBeenShown: true, oauthAccount, projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, allowedTools: [] } } };
  const own = { mode: 0o600, flag: "wx" };
  writeFileSync(join(config, ".claude.json"), JSON.stringify(state, null, 2), own);
  // Without this the TUI registers itself as this machine's claude-cli:// handler (a .desktop file and xdg-mime on Linux,
  // an app in ~/Applications on macOS, a registry key on Windows), taking it from the person's own Claude Code.
  writeFileSync(join(config, "settings.json"), JSON.stringify({ ...look.settings, disableDeepLinkRegistration: "disable", autoUpdates: false }, null, 2), own);
  mkdirSync(join(config, "themes"), { mode: 0o700 });
  for (const [path, text] of Object.entries(look.files)) if (text !== undefined) writeFileSync(join(config, path), text, own);
  const caPath = join(dir, "ca.pem");
  writeFileSync(caPath, shim.caPem, own);
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !STRIPPED.test(key)));
  const proxy = { HTTPS_PROXY: shim.proxyUrl, https_proxy: shim.proxyUrl, HTTP_PROXY: shim.proxyUrl, http_proxy: shim.proxyUrl, NO_PROXY: "", no_proxy: "" };
  // What the TUI keeps for itself besides its config (its data, state and cache, ~/.local and ~/.cache by default, and
  // its temporary files) stays in this folder too, never in the person's home or their own Claude Code's temp folder.
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  // TMPDIR is the temporary folder on Linux and macOS, TMP and TEMP on Windows.
  const keeps = { XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"), XDG_CACHE_HOME: join(dir, "cache"), TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  return {
    args: ["--cloud", shim.sessionId],
    env: { ...kept, ...QUIET_ENV, ...proxy, ...keeps, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_OAUTH_TOKEN: DUMMY_TOKEN, NODE_EXTRA_CA_CERTS: caPath, ...(shim.model ? { ANTHROPIC_MODEL: `${shim.model}[1m]` } : {}), ...(EFFORTS.includes(effort) ? { CLAUDE_CODE_EFFORT_LEVEL: effort } : {}) },
    cwd: work,
    dir,
    keep: (to) => keepFiles(work, to),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
