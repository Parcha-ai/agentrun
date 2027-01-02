// `npx @parcha/agentrun agents list`: the server's API from the terminal. Every command is an operation of the server's
// OpenAPI document, read from the generated table (commands.generated.mjs); nothing here is written per command. Waiting for
// a run and following it live (runs start --wait, runs message --wait, runs wait, runs timeline --follow) are
// follow.mjs's; the commands that read a secret from stdin (login, logout) are login.mjs's, skill install is skill.mjs's,
// and template validate and template eval, which check and run a package folder on this machine, are template.mjs's, harness install
// (the harness its owner installs: goose) is harness.mjs's, and service
// (AgentRun as a launchd or systemd user service) and stop (the AgentRun the installer started in the background) are
// service.mjs's, doctor (how this AgentRun is set up, read-only) is doctor.mjs's, export (an agent written as a template
// package folder) is export.mjs's, share (a run's bundle published to a share host with --to, or shown with --dry-run)
// and share delete are share.mjs's, and deploy (an agent's package sent to another AgentRun, with its lock, rollback and
// delete) is deploy.mjs's, and race start and race show (one task on 2 to 4 harness and model lanes, as the console's
// New race form starts one) are race.mjs's, and slack bridge (the Slack bridge, agentrun-slack, run against this
// AgentRun) is slack.mjs's. Any other word runs agentrun-WORD from PATH, as git runs git-WORD (externalOf, below).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir, constants as osConstants } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve, win32 } from "node:path";
import { parseArgs } from "node:util";
import { COMMANDS, SECRET_ROUTES } from "./commands.generated.mjs";
import { ALL, FLAGS, MAX_PAGES, REQUEST_MS, START_ANSWER_MS, START_MS, WAIT, backoff, followTimeline, fundsLine, pause, timelineMark, timerMs, waitRun } from "./follow.mjs";
import { proxied, throughProxy } from "./https-proxy.mjs";
import { guarded, refusalExit } from "./login.mjs";
import { LOCAL } from "./local.mjs";
import { CLI_USER_AGENT } from "./own.mjs";
import { noAgentThere, refusalOf } from "./pane.mjs";
import { apiBase, bare404Words, checkedBase, consoleOf, entitlementLine } from "./target.mjs";

/** Names of removed commands, and pi's, removed and built in again. An older CLI installed agentrun-NAME programs for them,
 *  so PATH is never searched for these (`agentrun PI` never finds an old agentrun-pi on a disk that ignores case). They
 *  stay CLI words, so a launcher flag before one (--base-url URL agy) still gets the CLI's unknown-command refusal. */
const RETIRED = new Set(["pi", "agy"]);
export const NOUNS = new Set(["api", "help", ...RETIRED, ...[...COMMANDS, ...LOCAL].map((entry) => entry.command[0])]);
const DEFAULT_BASE_URL = "http://127.0.0.1:7340/v2"; // key-gate: loopback-rule the default address of the server started on this machine
const START = "start it with `npx @parcha/agentrun`, or pass --base-url (or set AGENTRUN_BASE_URL) to the address the server printed";
const GLOBAL = { "base-url": { type: "string" }, data: { type: "string" }, help: { type: "boolean", short: "h" } };
const BODY = "--body JSON|@FILE|-";
const ACCEPT = "application/json, */*";
const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\b/;
// A header value fetch takes: no line break or other control character, nothing outside Latin-1.
const BAD_HEADER = /[\0-\x08\x0a-\x1f\x7f]|[^\0-\xff]/;
// OpenSSL's codes for a certificate whose signer Node.js doesn't know.
const UNTRUSTED = /SELF_SIGNED_CERT|^UNABLE_TO_(GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE)/;

class Exit extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const usageError = (message) => new Exit(2, message);
const flag = (name) => name.replace(/_/g, "-").toLowerCase();

/** The flags that take the next word as their value: --data, --base-url, the server's --port, and each hand-written
 *  command's own (login's and deploy's --to, deploy's --params). */
const VALUED = new Set(["--data", "--base-url", "--port", ...LOCAL.flatMap((entry) => Object.entries(entry.options ?? {}).filter(([, option]) => option.type === "string").map(([name]) => `--${name}`))]);

/** The words of `argv` that are not flags, past the values of the flags placed before a command or a verb. */
export function words(argv) {
  const found = [];
  for (let i = 0; i < argv.length; i++) {
    if (VALUED.has(argv[i])) i++;
    else if (!argv[i].startsWith("-")) found.push(argv[i]);
  }
  return found;
}

/** Every command: `keep` (served's) narrows the list to the ones the named server serves, and `note` says what it left
 *  out or why it could not tell. */
const HELP = ({ keep = () => true, note } = {}) => {
  const groups = new Map();
  for (const entry of [...COMMANDS, WAIT, ...LOCAL].filter(keep)) {
    const { command, summary } = entry;
    groups.set(command[0], command.length === 1 ? [summary] : [...(groups.get(command[0]) ?? []), command[1]].sort());
  }
  const width = Math.max(...[...groups.keys()].map((noun) => noun.length));
  return [
    "Usage: npx @parcha/agentrun <command> [args] [--base-url URL] [--data DIR]",
    "",
    "Commands (agentrun <command> --help for a command's arguments):",
    ...[...groups].map(([noun, verbs]) => `  ${noun.padEnd(width)}  ${verbs.join(", ")}`),
    `  ${"api".padEnd(width)}  METHOD PATH [${BODY}] [--header 'NAME: VALUE'], any route, PATH under the base URL (/agents)`,
    ...(note ? ["", note] : []),
    "",
    "agentrun connect [--origin URL] pairs selected coding-agent sessions (Claude Code, Codex, pi, OpenCode, Goose, Grok Build (Cursor), Antigravity, Copilot) with a workspace.",
    "agentrun connect status shows delivery, and agentrun connect disconnect ends observation.",
    "",
    "Any other NAME, when it comes first: agentrun NAME [args] runs the program agentrun-NAME from an absolute folder of",
    "PATH with the rest of the arguments and passes on its exit code, as git runs git-NAME; a tool adds a command by",
    "installing agentrun-NAME.",
    "",
    "With a server named by --base-url, AGENTRUN_BASE_URL or a sign-in, help lists only the commands that server serves,",
    "read from its GET /openapi.json (AgentRun cloud serves fewer than a server of your own); agentrun help --all lists",
    "every command.",
    "",
    "The server: --base-url, else AGENTRUN_BASE_URL, else base_url in $XDG_CONFIG_HOME/agentrun/config.json, else the",
    "server started on this machine with the data directory (--data, default ~/.agentrun); /v2 is added to an address",
    "whose path holds none, its path prefix kept. The token: AGENTRUN_API_KEY, else api_key in the config file (for",
    "the same address, with or without /v2), else that server's own (its .token file, or AGENTRUN_TOKEN for one started",
    "with its token there; AGENTRUN_TOKEN goes to no other address); it is never a flag and never printed. agentrun login",
    "--base-url URL checks a token read from stdin and writes the config file (0600), or on a terminal signs in with a",
    "device code when the server offers one; agentrun login --to URL (or cloud) signs in with a device code when the",
    "server offers one, else reads the token from stdin; agentrun logout removes it. agentrun login --share URL keeps a",
    "share host's token in its own entry of the same file, which agentrun share --to and share delete alone read.",
    "Keys and other secrets are set in the console, signed in: the token can't write one, so no API command does;",
    "npx @parcha/agentrun secrets connect 1password is the server's own command on its host, the token on stdin.",
    "Output: the response's JSON on stdout, a file's bytes as they are; an error's on stderr. Exit codes: 0 ok, 1 the",
    "server refused, 2 bad usage (a bad base URL among it), 3 the server cannot be reached, 4 no token, the token was",
    "refused, or the config file, the server's record or its token file was refused, 5 the server does not offer the",
    "command here (501, unsupported_here; the error says why). For panes ls and panes rm, a proxy 404 is an unexpected",
    "response (1); a 405 or the server's own no route 404 means unsupported (5).",
    "runs wait, runs start --wait and runs message --wait",
    "print the run once it ends or waits on a person (runs message --wait and runs wait --message MESSAGE_ID once the",
    "message's own turn does), or once a turn ends on a run a terminal attached to it keeps open: 0 completed or that",
    "turn ended, 1 failed, cancelled or --timeout passed (it goes on), 6 the run refused the message waited for (nothing is",
    "printed; the reason is on stderr), or runs wait alone printed an answer older than a message the run refused,",
    "8 it waits on a person (a question, its spend cap, a stopped turn, a paused workflow). runs timeline --follow prints",
    "the timeline's pages as they come, one JSON object per line, until the run ends: 0 completed, 1 failed or cancelled.",
  ].join("\n");
};

/** How long help waits for the named server's document before it lists every command. */
const SERVED_MS = 5_000;

/** The commands the server a command would talk to serves, for help: `{ keep, note }`, keep true for a command whose
 *  operation the server's own document (GET /openapi.json, which answers anyone) holds and does not mark
 *  x-agentrun-serve-unsupported, and for a command with no operation of its own. Only a server named by --base-url,
 *  AGENTRUN_BASE_URL or a sign-in is read, and no token is sent; for the server on this machine, `--all`, or a setting
 *  that cannot be read, every command is kept. A document not read keeps every command too, its note saying why. */
async function served(argv, env) {
  const { values } = parse(argv, { ...GLOBAL, all: { type: "boolean" } }, [words(argv)[0] ?? "help"]);
  if (values.all === true) return {};
  let base;
  try {
    const named = namedOf(values, env, configOf(env));
    base = named && checkedBase(named.given);
  } catch {
    return {};
  }
  if (!base) return {};
  const all = "agentrun help --all lists every command.";
  let doc;
  try {
    const response = await fetch(`${base}/openapi.json`, { headers: { accept: "application/json", "user-agent": CLI_USER_AGENT }, signal: AbortSignal.timeout(SERVED_MS) });
    if (!response.ok) return { note: `Every command is listed: the server at ${base} did not give its commands (GET /openapi.json answered ${response.status}).` };
    doc = await response.json();
  } catch (error) {
    return { note: `Every command is listed: the server at ${base} did not give its commands (${error?.cause?.code ?? error?.name}).` };
  }
  const ops = new Set();
  for (const item of Object.values(doc?.paths ?? {})) {
    for (const op of Object.values(item ?? {})) if (typeof op?.operationId === "string" && !op["x-agentrun-serve-unsupported"]) ops.add(op.operationId);
  }
  if (!ops.size) return { note: `Every command is listed: the server at ${base} answered GET /openapi.json with no operations.` };
  const keep = (entry) => typeof entry.operationId !== "string" || ops.has(entry.operationId);
  const hidden = [...COMMANDS, ...LOCAL].filter((entry) => !keep(entry)).length;
  return { keep, note: hidden ? `${hidden} command${hidden === 1 ? " is" : "s are"} not listed: the server at ${base} does not serve ${hidden === 1 ? "it" : "them"} (its /openapi.json). ${all}` : undefined };
}

const usageOf = (entry) => `agentrun ${entry.command.join(" ")}${entry.pathParams.map((name) => ` ${name.toUpperCase()}`).join("")}`;
const helpOf = (entry, flags) => {
  const width = Math.max(0, ...flags.map(([name]) => name.length));
  return [`Usage: ${usageOf(entry)}${flags.length ? " [flags]" : ""}`, "", `${entry.summary}${entry.method ? ` (${entry.method} ${entry.path})` : ""}`, ...(flags.length ? ["", ...flags.map(([name, text]) => `  ${name.padEnd(width)}  ${text}`.trimEnd())] : [])].join("\n");
};
/** A route that takes bytes (application/octet-stream, or any type): its body goes with any --body-type but JSON's as given. */
/** What --body-type's help adds for a route of bytes: a `*` route sends any type as given, an octet-stream one any but JSON. */
const asGiven = (types) => (types.includes("*/*") ? "; any type is sent as given" : types.includes("application/octet-stream") ? "; any other than JSON is sent as given" : "");
const defaultType = (types) => (types.includes("application/json") ? "application/json" : types.includes("*/*") ? "application/octet-stream" : types[0]);
/** The body's type when --body-type is not given. A rawBody operation (a file's write, which also takes JSON for a
 *  browser) sends --body as its bytes, and JSON only when a field flag builds the body; any other, defaultType. */
const defaultTypeOf = (entry, fieldsGiven) => (entry.rawBody && !fieldsGiven ? "application/octet-stream" : defaultType(entry.bodyTypes));

/** What a body made of flags alone carries besides them, as help says it. */
const fillLine = (fill) => `Built from flags alone, the body also has: ${Object.entries(fill).map(([name, value]) => `${name} ${JSON.stringify(value)}`).join(", ")}.`;

function commandHelp(entry) {
  const flags = [...entry.query, ...entry.headers, ...entry.bodyFlags].map((f) => {
    const value = f.type === "boolean" ? "" : ` ${f.enum ? f.enum.join("|") : f.type.toUpperCase()}`;
    return [`--${flag(f.name)}${value}`, `${f.required ? "(required) " : ""}${f.description}`];
  });
  if (ALL.listing(entry)) flags.push(ALL.help);
  if (entry.hasBody) {
    flags.push([BODY, entry.secretBody ? "the body, from stdin or a file only: it holds a secret" : "the body, inline, from a file or from stdin; flags win over a JSON body's fields"]);
    flags.push(["--body-type TYPE", `the body's type: ${entry.bodyTypes.join(", ")} (default ${entry.rawBody ? "application/octet-stream, its bytes as they are; JSON when a field flag is given" : defaultType(entry.bodyTypes)})${asGiven(entry.bodyTypes)}`]);
  }
  const filled = entry.bodyFill ? `\n\n${fillLine(entry.bodyFill)}` : "";
  const own = FLAGS[entry.operationId];
  const help = `${helpOf(entry, [...flags, ...(own?.help ?? [])])}${filled}${own?.fieldsNote ? `\n\n${own.fieldsNote}` : ""}`;
  // The document's working body, ready to paste: single-quoted for a POSIX shell.
  return entry.example === undefined ? help : `${help}\n\nExample:\n  ${usageOf(entry)} --body '${JSON.stringify(entry.example).replace(/'/g, "'\\''")}'`;
}

const nounHelp = (noun, entries, { keep = () => true, note } = {}) => [`Usage: agentrun ${noun} <verb> [args]`, "", ...entries.filter(keep).map((entry) => `  ${usageOf(entry).padEnd(40)}  ${entry.summary}`), ...(note ? ["", note] : [])].join("\n");

/** `file`'s JSON, or undefined when there is none. Never its text in a message: it may hold a key. */
export function readJson(file, text) {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw usageError(`${file} is not valid JSON.`);
  }
}

/** `file`'s text when it is a regular file of this user's that no one else may read or write, through no link; undefined
 *  when there is none. A file that fails that is refused: another user could have written it. */
export function privateFile(file) {
  let fd;
  try {
    // O_NONBLOCK: a FIFO planted there opens at once, and fstat refuses it, rather than the open waiting for a writer.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new Exit(4, `${file} ${error.code === "ELOOP" ? "is a link" : `cannot be read (${error.code})`}; refusing it.`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0) {
      throw new Exit(4, `${file} is not a private file of yours (a regular file you own, mode 0600); refusing it.`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Whether process `pid` runs: one of another user's still counts. Hand-written commands get it as `cli.alive`. */
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
};

/** A base URL as every command takes it (target.mjs checkedBase): its API base, or a refusal `where` names; the URL
 *  itself is never echoed, as it may hold a password. */
function baseOf(given, where) {
  const base = checkedBase(given);
  if (base === undefined) throw usageError(`${where} must be an http or https URL with no query, fragment, user or password: the server's address, or its API's base ending /v2.`);
  return base;
}

const isBase = (url) => checkedBase(url) !== undefined;

/** The token of the server on this machine whose data directory is `data` and whose record is `record`: one started with
 *  its token in AGENTRUN_TOKEN (its record names no token file) takes AGENTRUN_API_KEY, else AGENTRUN_TOKEN, and is
 *  refused (exit 4) when neither is set; else the directory's private .token. Undefined when that file is not there.
 *  Every command (targetOf) and the doctor read it so. */
function localToken({ data, record, env }) {
  if (record && !record.token_file) {
    const token = env.AGENTRUN_API_KEY || env.AGENTRUN_TOKEN;
    if (!token) throw new Exit(4, `The server recorded in ${join(data, ".server.json")} was started with its token in AGENTRUN_TOKEN; set AGENTRUN_API_KEY (or AGENTRUN_TOKEN) to it.`);
    return token;
  }
  return privateFile(join(data, ".token"))?.trim() || undefined;
}

/** Where the request goes and the token it carries. A token goes only with the address it came with: the local
 *  server's own token is never sent to another server. The local token is localToken's. */
/** The CLI config file and what it holds: `{}` when there is none, refused (exit 4) when it is not a CLI config. */
function configOf(env) {
  const configFile = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentrun", "config.json");
  const config = readJson(configFile, privateFile(configFile)) ?? {};
  if (["base_url", "api_key"].some((field) => config[field] !== undefined && typeof config[field] !== "string")) {
    throw new Exit(4, `${configFile} is not a CLI config (base_url and api_key, when there, are strings); refusing it.`);
  }
  return { configFile, config };
}

/** The setting that names the server's address (--base-url, else AGENTRUN_BASE_URL, else the config's base_url), its
 *  value, and how to name another with it: what a refusal points at. Undefined when none does: the server on this
 *  machine. */
function namedOf(values, env, { configFile, config }) {
  if (values["base-url"] !== undefined) return { setting: "--base-url", given: values["base-url"], fix: "pass --base-url the server's address" };
  if (env.AGENTRUN_BASE_URL !== undefined) return { setting: "AGENTRUN_BASE_URL", given: env.AGENTRUN_BASE_URL, fix: "set AGENTRUN_BASE_URL to the server's address" };
  if (config.base_url !== undefined) return { setting: `base_url in ${configFile}`, given: config.base_url, fix: "sign in to the right server with `agentrun login --to URL`" };
  return undefined;
}

function targetOf(values, env) {
  const data = resolve(values.data ?? join(homedir(), ".agentrun"));
  const { configFile, config } = configOf(env);
  const recordFile = join(data, ".server.json");
  const record = readJson(recordFile, privateFile(recordFile));
  // A record whose base_url baseOf refuses is refused as a malformed one is, exit 4: the file is wrong, not the usage.
  if (record !== undefined && (typeof record?.base_url !== "string" || !isBase(record.base_url) || !Number.isInteger(record.pid) || record.pid <= 0)) {
    throw new Exit(4, `${recordFile} is not a server record (base_url an http or https URL with no query, fragment, user or password, pid a positive whole number); refusing it.`);
  }
  const stale = record && `The server recorded in ${recordFile} (pid ${record.pid}) is not running; start it with \`npx @parcha/agentrun\` or set AGENTRUN_BASE_URL.`;
  const local = baseOf(record?.base_url ?? DEFAULT_BASE_URL, `base_url in ${recordFile}`);
  const named = namedOf(values, env, { configFile, config });
  const base = named ? baseOf(named.given, named.setting) : local;
  // The config's token goes only to the API base its address names, by the same rule: kept with or without /v2, the
  // same server. apiBase changes no origin, so a token never reaches another one.
  let token = env.AGENTRUN_API_KEY || (config.base_url && base === apiBase(config.base_url) ? config.api_key : undefined);
  // Where the key came from, for what a 401 tells the caller to do: a new key set in AGENTRUN_API_KEY, or a new sign-in
  // (the config's). The local server's own token is neither.
  const keyFrom = env.AGENTRUN_API_KEY ? "env" : token ? "config" : undefined;
  const isLocal = base === local;
  if (isLocal && record && !alive(record.pid)) throw new Exit(3, stale);
  // Only here, on the local server's own address, is AGENTRUN_TOKEN sent; another address takes AGENTRUN_API_KEY or the
  // token kept for it.
  if (!token && isLocal) token = localToken({ data, record, env });
  if (!token) {
    throw new Exit(4, isLocal
      ? `No token: AGENTRUN_API_KEY is not set and ${join(data, ".token")} does not exist; ${START}.`
      : `No token for ${base}: sign in to it with \`agentrun login --to ${base}\`, or set AGENTRUN_API_KEY to an API key for it.`);
  }
  if (BAD_HEADER.test(token)) throw new Exit(4, "The API key is not a valid header value (it holds a line break, a control character or a character outside Latin-1).");
  // A server that isn't this machine's, not reached: its address and the setting that named it, never advice to start
  // one here.
  const check = (code) => UNTRUSTED.test(code) ? "Node.js does not trust the certificate it answered with: where a company's proxy signs its own, set NODE_USE_SYSTEM_CA=1 to trust what this machine trusts"
    : proxied(base) ? "It is reached through the proxy HTTPS_PROXY names: check that proxy, name the server in NO_PROXY"
    : "Check this machine's network";
  const far = !isLocal && named ? (code) => `Cannot reach the server at ${base} (${code}), the address ${named.setting} names. ${check(code)}, or ${named.fix}.` : undefined;
  // The key's source by name, and the file that holds it when one does (`agentrun whoami`): never the key.
  const source = keyFrom === "env" ? { key: "AGENTRUN_API_KEY", file: null }
    : keyFrom === "config" ? { key: "agentrun login", file: configFile }
    : record && !record.token_file ? { key: "AGENTRUN_TOKEN", file: null }
    : { key: "this machine's server token", file: join(data, ".token") };
  return { base, token, keyFrom, source, far, unreachable: isLocal && record ? stale : undefined };
}

/** What the CLI adds to a 401 for a key the caller gave (keyFrom: AGENTRUN_API_KEY or the config's): the key was refused,
 *  why it may be, and how to get one that works. Never the key. */
const keyRefused = (target) =>
  `The server at ${target.base} refused the API key (401): it is not a valid key there, or it was revoked or has expired. ${target.keyFrom === "env" ? "Make a new key and set AGENTRUN_API_KEY to it." : `Make a new key and sign in again: agentrun login --to ${target.base}`}`;

async function readBody(value, stdin) {
  if (value === "-") {
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  if (value.startsWith("@")) {
    try {
      return readFileSync(value.slice(1));
    } catch (error) {
      throw usageError(`--body ${value}: ${error.code === "ENOENT" ? "no such file" : `cannot be read (${error.code})`}`);
    }
  }
  return Buffer.from(value);
}

/** The JSON in `bytes`, as `{ value }`, or undefined when they hold none. */
function jsonOf(bytes) {
  try {
    return { value: JSON.parse(bytes.toString("utf8")) };
  } catch {
    return undefined;
  }
}

/** One MCP tool's name as a template apply's `grants` take it, `mcp:<toolkit>/<tool>`, by the server's rules for each part
 *  (serve tool-names.ts SERVER and TOOL): never a wildcard or a nested path. */
const MCP_TOOL = /^mcp:[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9_-]{1,64}$/;

/** The JSON body `bytes` (none: `{}`) with `names` added to its grants, each once, its own grants first. */
function withGrants(bytes, names) {
  const object = bytes === undefined ? {} : jsonOf(bytes)?.value;
  if (object === null || typeof object !== "object" || Array.isArray(object)) throw usageError("--body is not a JSON object, so it cannot take --grant.");
  if (object.grants !== undefined && !Array.isArray(object.grants)) throw usageError("--body's grants is not a list, so --grant cannot add to it.");
  return JSON.stringify({ ...object, grants: [...new Set([...(object.grants ?? []), ...names])] });
}

function coerce(f, value) {
  if (f.type === "boolean") return value;
  if (f.type === "number" || f.type === "integer") {
    const n = Number(value);
    if (value.trim() === "" || !Number.isFinite(n) || (f.type === "integer" && !Number.isInteger(n))) throw usageError(`--${flag(f.name)} takes ${f.type === "integer" ? "a whole number" : "a number"}, not ${value}`);
    return n;
  }
  if (f.enum && !f.enum.includes(value)) throw usageError(`--${flag(f.name)} takes one of ${f.enum.join(", ")}, not ${value}`);
  return value;
}

const refuseInline = (what, value) => {
  if (value !== undefined && value !== "-" && !value.startsWith("@")) throw usageError(`${what} carries a secret: pass the body on stdin (--body -) or in a file (--body @FILE), never on the command line.`);
};

/** A body refused inline for a request whose path ends like a secret route once resolved (`landed`, secretAt's): it may
 *  be any command's (a home file at settings/tool-keys/x), but the guard fails closed, and says so. */
const refuseLanded = (landed, value) => {
  if (value !== undefined && value !== "-" && !value.startsWith("@")) throw usageError(`This request's path, with the base URL's, ends like the secret route ${landed.method} ${landed.path}, so its body is held as a secret: pass it on stdin (--body -) or from a file (--body @FILE), not on the command line.`);
};

/** The operation whose body carries a secret that `method` on `url` reaches, once its path is normalized as fetch
 *  normalizes it (`..`, `.`, their encoded forms, repeated slashes): the operation's route at the end of the path,
 *  whatever part of it the base URL holds. */
function secretAt(method, url) {
  const pathname = new URL(url).pathname.replace(/\/{2,}/g, "/");
  const route = (entry) => new RegExp(`(?:^|/)${entry.path.slice(1).split(/\{[^}]+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}/?$`);
  return SECRET_ROUTES.find((entry) => entry.method === method && route(entry).test(pathname));
}

/** Requests to the target, each with its token (follow.mjs makes its own through one): `fetch(path, init)`, exit 3 for
 *  a server not reached, a refused answer's body on stderr with its exit code, and JSON on stdout. */
function clientOf(target, io) {
  return {
    io,
    // Send default headers only when absent and always use the target's token.
    fetch: (path, { method = "GET", headers = {}, body, signal } = {}) => {
      const sent = new Headers(headers);
      if (!sent.has("accept")) sent.set("accept", ACCEPT);
      if (!sent.has("user-agent")) sent.set("user-agent", CLI_USER_AGENT);
      sent.set("authorization", `Bearer ${target.token}`);
      return fetch(`${target.base}${path}`, { method, signal, headers: sent, ...(body !== undefined ? { body } : {}) });
    },
    // Only the cause's code: a fetch error's message can quote a header, the token's among them.
    unreachable: (error) => {
      const code = error?.cause?.code ?? error?.name;
      return new Exit(3, target.unreachable ?? target.far?.(code) ?? `Cannot reach the server at ${target.base} (${code}); ${START}.`);
    },
    // A bare 404 to a request a key may be refused (target.mjs bare404Words), as this CLI's error in its place. Its code is
    // the one refusalOf gives a bare 404, never `not_found`, which a pane's start takes for a missing agent.
    bareNotFound(method, path, response, bytes, list) {
      const message = bare404Words(target.base, method, path, response.status, jsonOf(bytes)?.value, list);
      return message === undefined ? undefined : Buffer.from(JSON.stringify({ error: { code: "http_404", status: 404, message } }));
    },
    refused(response, bytes) {
      // A 501 is no refusal: the server does not offer the operation here. Its error's JSON says so, with the capability
      // that is off when it names one; exit 5.
      if (response.status === 501) return io.stderr.write(`${JSON.stringify(unsupported(bytes))}\n`), refusalExit(501);
      io.stderr.write(bytes.length ? bytes : `${response.status} ${response.statusText}`);
      if (!bytes.length || bytes.at(-1) !== 10) io.stderr.write("\n");
      // The server's answer stays first and whole; the CLI's own line follows it.
      if (response.status === 401 && target.keyFrom) io.stderr.write(`${keyRefused(target)}\n`);
      const error = jsonOf(bytes)?.value?.error;
      const unentitled = entitlementLine(target.base, response.status, error);
      if (unentitled) io.stderr.write(`${unentitled}\n`);
      // A start or a message refused for funds (402 insufficient_credits): where to add them.
      const funds = response.status === 402 ? fundsLine(error, consoleOf(target.base)) : undefined;
      if (funds) io.stderr.write(`${funds}\n`);
      return refusalExit(response.status);
    },
    print: (value) => io.stdout.write(`${io.stdout.isTTY ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`),
  };
}

/** A 501's error as this CLI prints it: the server's error object (when its body is one) with its status, its code
 *  unsupported_here unless it names another, and its message, which says why; a body with no message gets one of this
 *  CLI's own, naming the capability that is off when the error names one. */
function unsupported(bytes) {
  let error = {};
  try {
    const parsed = JSON.parse(bytes.toString("utf8"))?.error;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) error = parsed;
  } catch {
    // not JSON: no error object to keep
  }
  const capability = typeof error.capability === "string" && /^[\w.-]+$/.test(error.capability) ? error.capability : undefined;
  const code = typeof error.code === "string" ? error.code : "unsupported_here";
  const message = typeof error.message === "string" && error.message.trim() ? error.message : `The server does not offer this here${capability ? `: ${capability} is off` : ""}.`;
  return { error: { ...error, code, status: 501, message } };
}

/** A server restarting (or a gateway in front of it) answers 503 with `details.reason` `server_unavailable` until it is
 *  back, which can take a minute or more: a GET, or a request with an Idempotency-Key, is sent again for up to
 *  RESTART_BUDGET_MS from the first such answer, each wait the backoff capped at RESTART_STEP_MS and never under the
 *  server's own (its Retry-After, or its error's retry_after_ms). A read the server was too busy for (RESTART_REASONS)
 *  is waited out the same way. A write with no key is sent once. */
const RESTART_BUDGET_MS = 120_000;
const RESTART_STEP_MS = 5_000;
/** The `details.reason`s waited out, each with the one status the server gives it: a restart, and the three a read is
 *  turned away with, nothing read, while too many are under way or the server is behind. */
const RESTART_REASONS = new Map([["server_unavailable", 503], ["loop_behind", 503], ["server_busy", 503], ["caller_busy", 429]]);

/** One request: `{ response, bytes }`, `{ code, status, resent }` once it was refused (its error on stderr; `resent` when
 *  it had been sent again after a restart's or a gateway's 5xx, so an earlier try may have been taken), or `{ late: true }` once
 *  `signal`, when given, ended it first. A server restarting, or too busy for a read, is waited out as
 *  RESTART_BUDGET_MS says, nothing printed until its last answer. With `retryable`, a refusal to send again
 *  (retryAfterOf) is `{ retryAfterMs, response, bytes }` instead, nothing printed: the caller sends it again or refuses
 *  it (its own rule, the restart's too); and a request that got no answer (a connection refused or closed before it) is
 *  `{ dropped: error }`, not exit 3. */
async function request(client, { method, path, headers, body, type, signal, retryable }) {
  const sent = new Headers(headers);
  if (body !== undefined) sent.set("content-type", type);
  const restartable = !retryable && (method === "GET" || sent.has(IDEMPOTENCY_KEY));
  for (let since, restarts = 0; ; ) {
    try {
      const response = await client.fetch(path, { method, signal, headers: sent, body });
      const answered = Buffer.from(await response.arrayBuffer());
      if (response.ok) return { response, bytes: answered };
      // A gateway's 5xx in front of the server (a CDN's 520 page) is this CLI's `unavailable`, never its page.
      const edge = edgeError(response, answered);
      const bare = client.bareNotFound(method, path, response, answered);
      const bytes = edge ?? bare ?? answered;
      // A gateway's 5xx is waited out as a restart is only by a request with a key (a start's): it may have been taken.
      if (restartable && (RESTART_REASONS.get(jsonOf(bytes)?.value?.error?.details?.reason) === response.status || (edge && sent.has(IDEMPOTENCY_KEY)))) {
        since ??= Date.now();
        const wait = Math.max(retryAfterHeader(response), namedWaitOf(bytes), Math.min(RESTART_STEP_MS, backoff(++restarts)));
        if (Date.now() + wait - since <= RESTART_BUDGET_MS) {
          await pauseOrAbort(wait, signal);
          // A wait in a suspended process ends late: past the budget, this refusal is the answer.
          if (Date.now() - since <= RESTART_BUDGET_MS) continue;
        }
      }
      const again = retryable ? retryAfterOf(response, bytes) : undefined;
      return again === undefined ? { code: client.refused(response, bytes), status: response.status, resent: since !== undefined, bare: bare !== undefined } : { retryAfterMs: again, response, bytes };
    } catch (error) {
      if (signal?.aborted) return { late: true };
      if (retryable) return { dropped: error };
      throw client.unreachable(error);
    }
  }
}

/** The error this CLI gives for a 5xx that carries no AgentRun error (a 501 always does): what a gateway or CDN in front
 *  of the server answers when it cannot get the server's answer (Cloudflare's 520 to 526, a proxy's 502), as its own
 *  page. It is `unavailable` and retryable, as the server's own is, with the edge's request id (x-request-id, else
 *  cf-ray) to quote; the page itself is never printed. Undefined for any other answer. */
function edgeError(response, bytes) {
  if (response.status < 500 || response.status === 501) return undefined;
  const error = jsonOf(bytes)?.value?.error;
  if (error !== null && typeof error === "object" && typeof error.code === "string") return undefined;
  const id = [response.headers.get("x-request-id"), response.headers.get("cf-ray")].find((value) => typeof value === "string" && /^[\w.:-]{1,128}$/.test(value));
  const message = `The server's gateway answered ${response.status} with no AgentRun error: the server may not have answered, or may not have been reached. Send it again; a start with the same Idempotency-Key starts no second run.`;
  return Buffer.from(JSON.stringify({ error: { code: "unavailable", message, retryable: true, details: { reason: "gateway_error", status: response.status }, ...(id ? { request_id: id } : {}) } }));
}

/** A refusal's own `retry_after_ms`, 0 when it names none. */
function namedWaitOf(bytes) {
  const ms = jsonOf(bytes)?.value?.error?.retry_after_ms;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** Retry-After in milliseconds (seconds or an HTTP date), 0 when there is none. */
function retryAfterHeader(response) {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** `pause(ms)`, ended early with the signal's reason once `signal` aborts. */
function pauseOrAbort(ms, signal) {
  if (!signal) return pause(ms);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => (clearTimeout(timer), reject(signal.reason));
    const timer = setTimeout(() => (signal.removeEventListener("abort", stop), resolve()), timerMs(ms));
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** The fetch failure codes that mean a connection closed before its answer, so the server may have taken the request:
 *  closed by the other side (undici's SocketError), or reset. Only these are sent again; any other failure (none
 *  reached, a failed TLS handshake, one unknown) never is. */
const CLOSED_MID_ANSWER = new Set(["UND_ERR_SOCKET", "ECONNRESET"]);

/** The wait before a refused request is sent again, or undefined when it is not one to send again. One to send again is
 *  an error marked `retryable: true` (a run still starting, a busy store, an install restarting), or a 409
 *  `idempotency_in_progress`: the first request under the same Idempotency-Key is still being made, so the next one
 *  answers what it made. The wait is the error's `retry_after_ms`, else the Retry-After header's seconds, else
 *  RETRY_MS. */
function retryAfterOf(response, bytes) {
  const error = jsonOf(bytes)?.value?.error;
  if (error?.retryable !== true && !(response.status === 409 && error?.code === "idempotency_in_progress")) return undefined;
  const ms = error.retry_after_ms;
  if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) return ms;
  const seconds = response.headers.get("retry-after")?.trim();
  return seconds && /^\d{1,6}$/.test(seconds) && Number(seconds) > 0 ? Number(seconds) * 1000 : RETRY_MS;
}

/** The wait before a refused request is sent again when the refusal names none. */
const RETRY_MS = 2_000;

/** One request, its answer on stdout; the exit code. */
async function send(client, req) {
  const { response, bytes, code } = await request(client, req);
  if (code !== undefined) return code;
  return printed(client, req, response, bytes);
}

/** An answer on stdout, as `send` prints it; 0. */
function printed(client, req, response, bytes) {
  const { io } = client;
  if (response.status === 204 || bytes.length === 0) return 0;
  const json = !req.raw && JSON_TYPE.test(response.headers.get("content-type") ?? "") ? jsonOf(bytes) : undefined;
  // A request that carried a secret (login.mjs): its copies cut from a JSON answer's values, or else from the text.
  if (client.scrub) return json ? client.print(client.scrub.value(json.value)) : io.stdout.write(client.scrub.text(bytes.toString("utf8"))), 0;
  if (json && io.stdout.isTTY) io.stdout.write(`${JSON.stringify(json.value, null, 2)}\n`);
  else if (json) io.stdout.write(bytes.at(-1) === 10 ? bytes : Buffer.concat([bytes, Buffer.from("\n")]));
  else io.stdout.write(bytes);
  return 0;
}

/** `--all`: every page of a list, each array of each page in one list, the first page's other fields kept, next_cursor null.
 *  A cursor the server answers twice, or a next page past MAX_PAGES, ends it, exit 1, and prints nothing: a server that
 *  keeps answering a cursor never keeps it reading. A page refused is that refusal's exit code. */
async function listAll(client, req, entry) {
  const at = new URL(req.path, "http://host");
  const name = `agentrun ${entry.command.join(" ")} --all`;
  const lists = new Map();
  // The cursors read so far, a --cursor it started from among them.
  const cursors = new Set(at.searchParams.has("cursor") ? [at.searchParams.get("cursor")] : []);
  let first;
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) return client.io.stderr.write(`${name}: the server still had a next page after ${MAX_PAGES}; stopped there and printed nothing. Narrow the list with its filters, or page it with --cursor.\n`), 1;
    const got = await request(client, { ...req, path: `${at.pathname}${at.search}` });
    if (got.code !== undefined) return got.code;
    const value = JSON_TYPE.test(got.response.headers.get("content-type") ?? "") ? jsonOf(got.bytes)?.value : undefined;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return client.io.stderr.write(`${name}: page ${page} is not a JSON object; printed nothing.\n`), 1;
    first ??= value;
    for (const [key, items] of Object.entries(value)) {
      if (!Array.isArray(items)) continue;
      if (!lists.has(key)) lists.set(key, []);
      for (const item of items) lists.get(key).push(item);
    }
    const next = value.next_cursor;
    if (next === null || next === undefined) break;
    if (typeof next !== "string" || next === "" || cursors.has(next)) return client.io.stderr.write(`${name}: the server answered the same next_cursor twice, or one that is not a cursor; stopped and printed nothing.\n`), 1;
    cursors.add(next);
    at.searchParams.set("cursor", next);
  }
  client.print({ ...first, ...Object.fromEntries(lists), next_cursor: null });
  return 0;
}

/** `--timeout SECONDS` in milliseconds. */
function timeoutOf(value) {
  if (value === undefined) return undefined;
  const seconds = coerce({ name: "timeout", type: "number" }, value);
  if (seconds <= 0) throw usageError(`--timeout takes a number of seconds above 0, not ${value}`);
  return seconds * 1000;
}

/** A run id goes whole into one path segment (encoded); one that fetch would read as no segment or a step up is none. */
const runIdOk = (id) => typeof id === "string" && !["", ".", ".."].includes(id);

/** A message id as `runs wait --message` takes it and prints it back: visible ASCII, no space, at most 256 characters. */
const messageIdOk = (id) => typeof id === "string" && /^[\x21-\x7e]{1,256}$/.test(id);

/** `runs wait RUN_ID [--timeout SECONDS] [--message MESSAGE_ID]`. */
async function wait(argv, env, io) {
  const { values, positionals } = parse(argv, { ...GLOBAL, timeout: { type: "string" }, message: { type: "string" } }, WAIT.command);
  if (values.help) return io.stdout.write(`${helpOf(WAIT, WAIT.help)}\n`), 0;
  const args = positionals.slice(WAIT.command.length);
  if (args.length !== 1) throw argumentError(WAIT, args, helpOf(WAIT, WAIT.help));
  if (!runIdOk(args[0])) throw usageError(`${usageOf(WAIT)}: RUN_ID may not be empty, . or ..`);
  if (values.message !== undefined && !messageIdOk(values.message)) throw usageError(`${usageOf(WAIT)}: --message takes a message id, the message_id runs message answers.`);
  const timeout = timeoutOf(values.timeout);
  return waitRun(clientOf(targetOf(values, env), io), args[0], timeout, values.message === undefined ? undefined : { message: values.message }, undefined, { refusals: values.message === undefined });
}

/** `runs message RUN_ID ... --wait`: the timeline read to its end first (timelineMark), then the message sent, then its
 *  turn waited for (waitRun with the message's id and that mark), all within --timeout when it is given, else each
 *  request as one of the wait's is. The message's answer is not printed: the run is, as runs wait prints it. */
async function messageAndWait(client, req, runId, timeout) {
  const deadline = timeout === undefined ? Infinity : Date.now() + timeout;
  const mark = await timelineMark(client, runId, deadline);
  if (mark.code !== undefined) return mark.code;
  if (mark.late) return client.io.stderr.write(`The run's timeline was not read within ${timeout / 1000} s; the message was not sent.\n`), 1;
  const sent = await sendMessage(client, req, runId, { deadline, answerMs: timeout === undefined ? REQUEST_MS : Infinity });
  if (sent.late) {
    const said = `The server did not answer the message within ${sent.bound / 1000} s; it may have taken it: ${sent.again}`;
    if (timeout === undefined) throw new Exit(3, said);
    return client.io.stderr.write(`${said}\n`), 1;
  }
  if (sent.code !== undefined) return sent.code;
  const message = jsonOf(sent.bytes)?.value?.message_id;
  // A retry under the same Idempotency-Key that the server answered with the first send's 202: that message went before
  // this command read the timeline, so its row may be in the mark already. It is waited for as runs wait --message waits,
  // but for a run that already ended: its read may say that the message's turn is over (waitRun `replayed`). Under a key
  // made for this command, a replayed answer is this command's own message, sent after the mark: the mark holds.
  const replayed = !sent.ownKey && sent.response.headers.get("idempotent-replayed") === "true";
  if (replayed) client.io.stderr.write(`The server answered this --idempotency-key with the message sent before (Idempotent-Replayed): waiting for its turn as \`agentrun runs wait ${runId} --message\` does.\n`);
  return waitRun(client, runId, timeout === undefined ? undefined : Math.max(1, deadline - Date.now()), { message: messageIdOk(message) ? message : undefined, mark: replayed ? undefined : mark.value, replayed, at: Date.parse(sent.response.headers.get("date")) });
}

/** How long `runs message` goes on sending a refused message again, from its first try: as long as a request with a key
 *  waits for a server that restarts. */
const MESSAGE_MS = RESTART_BUDGET_MS;

/** The message of `runs message`, sent until the server takes it: `{ response, bytes, ownKey }` (`ownKey`: its key was
 *  made here), `{ code }` once it was refused
 *  (its error on stderr), or `{ late: true, bound, again }` once a try had no answer within `bound` ms (`answerMs`, or what
 *  is left to `deadline`; neither given, a try is not cut), `again` how to look for it or send it again. It goes by the start's rules (startAndWait): a refusal to send
 *  again (retryAfterOf) or a connection closed before the answer (CLOSED_MID_ANSWER) is sent again after the backoff,
 *  never under the wait the refusal names, with the same body and Idempotency-Key (the one given, else one made here),
 *  so the run gets the message once. No key is made for a message for a trigger's firing, which the firing keys, nor for
 *  one that only asks what an earlier message under the caller's key became (`resolve_only`). No try is sent past
 *  MESSAGE_MS or `deadline`: a wait that would end there is not begun, one that did (the process was suspended) is not
 *  followed by a try, and the last refusal is the answer. */
async function sendMessage(client, req, runId, { deadline = Infinity, answerMs = Infinity } = {}) {
  const { io } = client;
  const began = Date.now();
  const until = Math.min(began + MESSAGE_MS, deadline);
  const asked = req.body === undefined ? undefined : jsonOf(req.body)?.value;
  const ownKey = req.headers[IDEMPOTENCY_KEY] === undefined && asked?.trigger_firing === undefined && asked?.resolve_only === undefined;
  const key = ownKey ? randomUUID() : req.headers[IDEMPOTENCY_KEY];
  const headers = key === undefined ? req.headers : { ...req.headers, [IDEMPOTENCY_KEY]: key };
  const again = `look for it with \`agentrun runs timeline ${runId}\`, or send it again ${key === undefined ? "with the same body" : `with --idempotency-key ${key}`} so that the run gets it once.`;
  let reached = false;
  // A connection closed before its answer, or a gateway's 5xx: the run may hold the message, so a refusal after it is not
  // the whole answer.
  let unanswered = false;
  const refusedNow = (code) => {
    if (unanswered) io.stderr.write(`A try had no answer from the server, so the run may have the message already: ${again}\n`);
    return { code };
  };
  for (let tries = 1; ; tries++) {
    const bound = Math.min(answerMs, Math.max(1, deadline - Date.now()));
    const sent = await request(client, { ...req, headers, retryable: true, signal: bound === Infinity ? undefined : AbortSignal.timeout(timerMs(bound)) });
    if (sent.late) return { late: true, bound, again };
    const spent = () => `${tries} tries in ${Math.round((Date.now() - began) / 1000)} s; the run may have the message already: ${again}`;
    // Only the cause's code: a fetch error's message can quote a header, the token's among them.
    const cause = sent.dropped && (sent.dropped.cause?.code ?? sent.dropped.name);
    if (sent.dropped && !CLOSED_MID_ANSWER.has(cause)) {
      if (!reached) throw client.unreachable(sent.dropped);
      throw new Exit(3, `The message could not be sent again (${cause}), ${spent()}`);
    }
    if (!sent.dropped && sent.retryAfterMs === undefined) return sent.code === undefined ? { ...sent, ownKey } : refusedNow(sent.code);
    reached = true;
    unanswered ||= sent.dropped !== undefined || reasonOf(sent.bytes) === "gateway_error";
    const wait = backoff(tries, sent.retryAfterMs);
    const over = () => {
      if (sent.dropped) throw new Exit(3, `The connection closed before the server answered the message (${cause}), ${spent()}`);
      return refusedNow(client.refused(sent.response, sent.bytes));
    };
    if (Date.now() + wait >= until) return over();
    const why = sent.dropped ? `The connection closed before the server answered the message (${cause})` : `The server has not taken the message yet (${sent.response.status} ${reasonOf(sent.bytes)})`;
    io.stderr.write(`${why}; sending it again in ${wait / 1000} s with the same ${key === undefined ? "body" : "Idempotency-Key"}.\n`);
    await pause(wait);
    if (Date.now() >= until) return over();
  }
}

// Levenshtein distance, keeping just the preceding row. A unique prefix can also match a longer flag.
function closeFlag(typed, name) {
  if (name.startsWith(typed)) return true;
  if (Math.abs(typed.length - name.length) > 2) return false;
  let row = Array.from({ length: name.length + 1 }, (_, i) => i);
  for (const letter of typed) {
    const next = [row[0] + 1];
    for (let i = 0; i < name.length; i++) {
      next.push(Math.min(next[i] + 1, row[i + 1] + 1, row[i] + Number(letter !== name[i])));
    }
    row = next;
  }
  return row.at(-1) <= 2;
}

const parse = (argv, options, command) => {
  // Positionals are allowed, so extra words are checked against the command's arity below
  // instead of raising ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL for the command itself.
  const config = { args: argv, options, allowPositionals: true, allowNegative: true };
  try {
    return parseArgs(config);
  } catch (error) {
    // Node supplies a code but no option name. Read tokens only on failure, preserving the no- prefix.
    const unknown = error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION";
    if (!unknown && error.code !== "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") throw usageError(error.message);
    const label = `agentrun ${command.join(" ")}`;
    const { tokens } = parseArgs({ ...config, strict: false, allowNegative: false, tokens: true });
    for (const { kind, name, rawName, value, inlineValue } of tokens) {
      if (kind !== "option") continue;
      const negated = name.startsWith("no-") && options[name.slice(3)]?.type === "boolean";
      if (unknown && !Object.hasOwn(options, name) && !negated) {
        const near = rawName.startsWith("--") ? Object.keys(options).filter((key) => closeFlag(name, key)) : [];
        const hint = near.length === 1 ? ` Did you mean --${near[0]}?` : "";
        throw usageError(`${label} has no flag ${rawName}.${hint} ${label} --help lists its flags.`);
      }
      if (!unknown && value !== undefined && (negated || options[name]?.type === "boolean")) break;
      if (!unknown && options[name]?.type === "string" && (value === undefined || (!inlineValue && /^-./.test(value)))) {
        const dash = value === undefined ? "" : ` One that begins with a dash is written ${rawName}="-...".`;
        throw usageError(`${label}: ${rawName} needs a value.${dash}`);
      }
    }
    throw usageError(error.message);
  }
};

/** Too many or too few words after a command. It says how many, never which: a word too many can be a token (an unquoted
 *  header's, or one meant for stdin), and stderr is kept in logs. */
function argumentError(entry, args, help) {
  const count = entry.pathParams.length;
  return usageError(`${help}\n\n${usageOf(entry)} takes ${count || "no"} argument${count === 1 ? "" : "s"}, given ${args.length}.`);
}

const checkHeader = (name, value) => {
  if (BAD_HEADER.test(value)) throw usageError(`The value of ${name} is not a valid header value.`);
};

async function api(argv, env, io) {
  const { values, positionals } = parse(argv, { ...GLOBAL, body: { type: "string" }, header: { type: "string", multiple: true } }, ["api"]);
  const [, method, path] = positionals;
  if (values.help || method === undefined) return io.stdout.write(`Usage: agentrun api METHOD PATH [${BODY}] [--header 'NAME: VALUE']...\n\nAny route of the server; PATH is under the base URL (/agents, /runs/RUN_ID).\n`), values.help ? 0 : 2;
  if (path === undefined || !path.startsWith("/") || positionals.length > 3) throw usageError(`Usage: agentrun api METHOD PATH [--body JSON|@FILE|-] [--header 'NAME: VALUE']...; PATH starts with /, and a header is one quoted word`);
  // fetch resolves `.` and `..` (and their encoded forms) against the base URL's own path, which may be longer than /v2.
  const segments = path.split(/[?#]/)[0].split("/").slice(1).map((segment) => segment.replace(/%2e/gi, "."));
  if (segments.some((segment, i) => segment === "." || segment === ".." || (segment === "" && i < segments.length - 1))) throw usageError("agentrun api: PATH may not hold a . or .. segment or an empty one (//).");
  const verb = method.toUpperCase();
  const secret = secretAt(verb, `http://host/v2${path}`);
  if (secret) refuseInline(`${verb} ${secret.path}`, values.body);
  // No prototype, so a header named __proto__ is a key of its own, not the object's prototype set.
  const headers = Object.create(null);
  for (const line of values.header ?? []) {
    const at = line.indexOf(":");
    const name = line.slice(0, at).trim();
    if (at <= 0 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw usageError("--header takes 'NAME: VALUE'.");
    if (["authorization", "cookie"].includes(name.toLowerCase())) throw usageError(`--header cannot set ${name}: the token is never a flag.`);
    // Node's fetch keeps its headers in a plain object and drops this one unsent: refused, so it is never lost unsaid.
    if (name.trim().toLowerCase() === "__proto__") throw usageError("--header cannot send a header named __proto__: Node's fetch drops it.");
    checkHeader(name, line.slice(at + 1).trim());
    headers[name.toLowerCase()] = line.slice(at + 1).trim();
  }
  const body = values.body === undefined ? undefined : await readBody(values.body, io.stdin);
  const type = headers["content-type"] ?? (body !== undefined && jsonOf(body) ? "application/json" : "application/octet-stream");
  const target = targetOf(values, env);
  // The base URL's own path counts too: --base-url .../v2/settings with PUT /tool-keys/exa reaches the secret route.
  const landed = secretAt(verb, `${target.base}${path}`);
  if (landed) refuseLanded(landed, values.body);
  // A body bound for a secret route: an error's answer is never printed, and the body's values are cut from the rest.
  const route = secret || landed;
  const client = route ? guarded(clientOf, target, io, body, route.publicFields) : clientOf(target, io);
  return send(client, { method: verb, path, headers, body, type });
}

/** A capabilities answer can say no. A failed read leaves the next send free to ask again. */
function zoneOffer(caps) {
  if (caps && typeof caps === "object" && !Array.isArray(caps)) return caps.features?.messages?.time_zone === true;
}

/** One optional read, without the restart waits or error output of an ordinary command. */
async function offersZone(client, signal) {
  try {
    const limit = AbortSignal.timeout(2_000);
    const response = await client.fetch("/capabilities", { signal: signal ? AbortSignal.any([signal, limit]) : limit });
    if (response.ok) return zoneOffer(await response.json());
    await response.body?.cancel();
  } catch {
    return undefined;
  }
}

function machineZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone || !/^[A-Za-z]/.test(zone)) return;
    // A remote terminal can inherit a server's UTC default. Regional names remain useful even at zero offset.
    if (/^Etc\//i.test(zone) || /^(?:UTC|UCT|Universal|Zulu|Greenwich|GMT(?:[+-]?\d+)?)$/i.test(zone)) return;
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** Leave explicit fields and machine requests alone. Insert into the original JSON so even large numbers in input
 *  survive a --body unchanged. The command's retry loops all take the resulting bytes. */
async function withMachineZone(client, body) {
  const value = body === undefined ? undefined : jsonOf(body)?.value;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.hasOwn(value, "time_zone") || "trigger_firing" in value || value.resolve_only) return body;
  const zone = machineZone();
  if (!zone || !(await offersZone(client))) return body;
  return body.toString().replace(/{/, `{"time_zone":${JSON.stringify(zone)}${Object.keys(value).length ? "," : ""}`);
}

/** Reuse a terminal's capabilities answer from choosing its agent or from an optional lookup on a write.
 *  Reconnecting clients can send the same key again after an uncertain response, even through a quiet
 *  client with no stdin of its own. Only the pending keys need to remember the choice. */
function terminalRequest() {
  let offered;
  async function zoneForSend(client, signal) {
    const zone = machineZone();
    if (!zone) return;
    // Share an in-flight read. Only a real answer, including a negative one, survives the send.
    const read = offered ??= offersZone(client, signal);
    const answer = await read;
    if (offered === read) offered = answer;
    return answer ? zone : undefined;
  }
  const pending = new Map();
  return async (client, req) => {
    if (req.method === "GET" && req.path === "/capabilities") {
      offered = undefined;
      const result = await request(client, req);
      if (result.bytes !== undefined) offered = zoneOffer(jsonOf(result.bytes)?.value);
      return result;
    }
    if (req.method !== "POST" || !/^\/(agents\/[^/]+\/runs|runs\/[^/]+\/messages)$/.test(req.path)) return request(client, req);
    const body = jsonOf(req.body)?.value;
    // A terminal can open with no words at all.
    if (!body || body.input?.content === "" || Object.hasOwn(body, "time_zone")) return request(client, req);
    const key = new Headers(req.headers).get(IDEMPOTENCY_KEY);
    if (!pending.has(key)) pending.set(key, zoneForSend(client, req.signal));
    const zone = await pending.get(key);
    const result = await request(client, zone ? { ...req, body: JSON.stringify({ ...body, time_zone: zone }) } : req);
    if (result.bytes !== undefined || key === null) pending.delete(key);
    return result;
  };
}

async function command(entry, argv, env, io) {
  const options = { ...GLOBAL };
  // A list's flag may be given several times: every value is kept, in order. Any other keeps its last.
  for (const f of [...entry.query, ...entry.headers, ...entry.bodyFlags]) options[flag(f.name)] = { type: f.type === "boolean" ? "boolean" : "string", ...(f.list ? { multiple: true } : {}) };
  if (entry.hasBody) Object.assign(options, { body: { type: "string" }, "body-type": { type: "string" } });
  Object.assign(options, FLAGS[entry.operationId]?.options);
  if (ALL.listing(entry)) options.all = { type: "boolean" };
  const { values, positionals } = parse(argv, options, entry.command);
  if (values.help) return io.stdout.write(`${commandHelp(entry)}\n`), 0;
  const args = positionals.slice(entry.command.length);
  if (args.length !== entry.pathParams.length) throw argumentError(entry, args, commandHelp(entry));
  // An agent names a file it wrote by its full path; the route takes the path from the run's work folder, /workspace.
  if (entry.operationId === "readRunFile") {
    const at = entry.pathParams.indexOf("path");
    if (args[at].startsWith("/workspace/")) args[at] = args[at].slice("/workspace/".length);
    else if (args[at].startsWith("/")) throw usageError(`${usageOf(entry)}: PATH is taken from the run's work folder, as \`agentrun runs files RUN_ID\` lists it: for example, notes/a.md.`);
  }
  // A `.` or `..` segment would take the request to another route once fetch normalizes the path.
  if (args.some((arg) => arg.split("/").some((segment) => segment === "." || segment === ".."))) throw usageError(`${usageOf(entry)}: an argument may not hold a . or .. path segment.`);
  const path = entry.path.replace(/\{([^}]+)\}/g, (_, name) => {
    const value = args[entry.pathParams.indexOf(name)];
    if (!entry.multiSegment.includes(name)) return encodeURIComponent(value);
    // A file path keeps its slashes, so no segment may be one fetch or the server would read otherwise.
    const segments = value.split("/");
    if (segments.some((segment) => segment === "" || /%2f/i.test(segment) || [".", ".."].includes(segment.replace(/%2e/gi, ".")))) {
      throw usageError(`${usageOf(entry)}: ${name.toUpperCase()} may not hold an empty, . or .. segment (plain or encoded) or an encoded slash.`);
    }
    return segments.map(encodeURIComponent).join("/");
  });
  const query = new URLSearchParams();
  for (const q of entry.query) {
    const value = values[flag(q.name)];
    if (value !== undefined) for (const one of q.list ? value : [value]) query.append(q.name, String(coerce(q, one)));
    else if (q.required) throw usageError(`${usageOf(entry)} needs --${flag(q.name)}.`);
  }
  const headers = {};
  for (const h of entry.headers) {
    const value = values[flag(h.name)];
    if (value !== undefined) checkHeader(`--${flag(h.name)}`, (headers[h.name] = String(coerce(h, value))));
    else if (h.required) throw usageError(`${usageOf(entry)} needs --${flag(h.name)}.`);
  }
  if (entry.secretBody) refuseInline(entry.command.join(" "), values.body);
  const fieldsGiven = entry.bodyFlags.some((f) => values[flag(f.name)] !== undefined);
  const type = values["body-type"] ?? (entry.hasBody ? defaultTypeOf(entry, fieldsGiven) : undefined);
  // A route that takes any type (*/*) takes JSON too; one that takes octet-stream takes any type but JSON as its bytes.
  const sentAsGiven = entry.bodyTypes.includes("*/*") || (entry.bodyTypes.includes("application/octet-stream") && !JSON_TYPE.test(type));
  if (values["body-type"] !== undefined && !entry.bodyTypes.includes(type) && !sentAsGiven) throw usageError(`${usageOf(entry)} takes a body of type ${entry.bodyTypes.join(", ")}.`);
  let body = values.body === undefined ? undefined : await readBody(values.body, io.stdin);
  const fields = entry.bodyFlags.filter((f) => values[flag(f.name)] !== undefined).map((f) => [f.name, coerce(f, values[flag(f.name)])]);
  if (fields.length && !JSON_TYPE.test(type)) throw usageError(`--${flag(fields[0][0])} is a field of the JSON body, and this body is ${type}.`);
  if (JSON_TYPE.test(type ?? "") && body !== undefined && !jsonOf(body)) throw usageError("--body is not JSON.");
  if (fields.length) {
    // Built from flags alone, the body also carries what the table fills (bodyFill: a JSON-RPC request's jsonrpc and id).
    const object = body === undefined ? { ...entry.bodyFill } : jsonOf(body).value;
    if (object === null || typeof object !== "object" || Array.isArray(object)) throw usageError("--body is not a JSON object, so it cannot take the flags' fields.");
    body = JSON.stringify({ ...object, ...Object.fromEntries(fields) });
  }
  // template apply's --grant and --grant-all (follow.mjs FLAGS): MCP tool names added to the body's grants.
  if (values.grant !== undefined || values["grant-all"] === true) {
    for (const name of values.grant ?? []) if (!MCP_TOOL.test(name)) throw usageError(`--grant takes an MCP tool's name, mcp:<toolkit>/<tool> (template get: template.mcp[].tools[].tool), not ${name}.`);
    if (!JSON_TYPE.test(type)) throw usageError(`--grant is a field of the JSON body, and this body is ${type}.`);
    body = withGrants(body, values.grant ?? []);
  }
  if (entry.bodyRequired && body === undefined) throw usageError(`${usageOf(entry)} needs a body: ${BODY}.`);
  // --wait as FLAGS adds it (runs start, runs message): a body field of that name (computers start's) is the body's alone.
  const waits = values.wait === true && FLAGS[entry.operationId]?.options?.wait !== undefined;
  if (values.timeout !== undefined && !waits) throw usageError("--timeout goes with --wait.");
  const timeout = timeoutOf(values.timeout);
  const search = query.size ? `?${query}` : "";
  const target = targetOf(values, env);
  const landed = !entry.secretBody && secretAt(entry.method, `${target.base}${path}`);
  if (landed) refuseLanded(landed, values.body);
  const client = entry.secretBody || landed ? guarded(clientOf, target, io, body, (entry.secretBody ? entry : landed).publicFields) : clientOf(target, io);
  if (values["grant-all"]) {
    // The package as the server holds it (GET /templates/{template}: `{template, instructions, skill_files, ...}`):
    // every tool each of its MCP needs lists, by the name grants take.
    const read = await request(client, { method: "GET", path: path.replace(/\/apply$/, ""), headers: {} });
    if (read.code !== undefined) return read.code;
    const mcp = jsonOf(read.bytes)?.value?.template?.mcp;
    const listed = (Array.isArray(mcp) ? mcp : []).flatMap((need) => (Array.isArray(need?.tools) ? need.tools : []).map((tool) => (typeof tool === "string" ? `mcp:${need.toolkit}/${tool}` : tool?.tool)).filter((name) => typeof name === "string" && MCP_TOOL.test(name)));
    if (!listed.length) io.stderr.write("--grant-all: the package lists no MCP tools, so none is granted.\n");
    body = withGrants(body, listed);
  }
  // runs start: a key made for this command when none is given, so a start sent again (by --wait, or by the person with
  // the key a failure prints) starts one run. A trigger firing's start takes none, the firing being its key.
  const starting = entry.operationId === "createRun";
  if (starting && headers[IDEMPOTENCY_KEY] === undefined && (body === undefined || jsonOf(body)?.value?.trigger_firing === undefined)) headers[IDEMPOTENCY_KEY] = randomUUID();
  if (values.attach !== undefined) {
    const firingId = body === undefined ? undefined : jsonOf(body)?.value?.trigger_firing?.firing_id;
    const seed = headers[IDEMPOTENCY_KEY] ?? (typeof firingId === "string" && firingId ? `firing ${firingId}` : undefined);
    const files = await attached(client, body, type, values.attach, seed, path);
    if (files.code !== undefined) return files.code;
    body = files.body;
  }
  if (io.stdin?.isTTY && (starting || entry.operationId === "sendMessage") && !headers["AgentRun-Replay-Only"]) {
    body = await withMachineZone(client, body);
  }
  const req = { method: entry.method, path: `${path}${search}`, headers, body, type, raw: entry.raw };
  if (values.follow) return followTimeline(client, req.path, headers);
  if (values.all) return listAll(client, req, entry);
  if (entry.operationId === "stopRun") return stopAndSettle(client, req, args[0]);
  if (entry.operationId === "listWorkspaceDiskFiles") return diskListed(client, req);
  if (!waits && starting) return keyedStart(client, req, { say: "agentrun runs start", flags: targetFlags(values) });
  if (!waits && entry.operationId === "applyTemplate") return appliedTemplate(client, req, values, args[0]);
  if (!waits && entry.operationId === "sendMessage") {
    const sent = await sendMessage(client, req, args[0]);
    return sent.code ?? printed(client, req, sent.response, sent.bytes);
  }
  if (!waits) {
    const code = await send(client, req);
    // Whoever reads the answer (a person, or a coding agent running this) is told whose text it holds, on a pipe too.
    const notice = FLAGS[entry.operationId]?.notice;
    if (code === 0 && notice) io.stderr.write(`${notice}\n`);
    return code;
  }
  if (entry.operationId === "sendMessage") return messageAndWait(client, req, args[0], timeout);
  return startAndWait(client, req, args[0], timeout, undefined, { say: "agentrun runs start", flags: targetFlags(values) });
}

const IDEMPOTENCY_KEY = "Idempotency-Key";

/** `template apply TEMPLATE`: the answer as `send` prints it, then on stderr: when it would make, or made, another agent
 *  from a template that already made one here, what to do instead (twinLine); and when the apply left the package's MCP
 *  tools ungranted (its not_granted warning), the line that grants them to the agent it made or updated (grantLine). */
async function appliedTemplate(client, req, values, template) {
  const { response, bytes, code } = await request(client, req);
  if (code !== undefined) return code;
  const printedCode = printed(client, req, response, bytes);
  const answer = jsonOf(bytes)?.value;
  const sent = req.body === undefined ? undefined : jsonOf(req.body)?.value;
  for (const line of [twinLine(answer, sent, values, template), grantLine(answer, sent, values)]) if (line) client.io.stderr.write(`${line}\n`);
  return printedCode;
}

/** A word as a shell reads it: as it is when it holds nothing a shell treats specially, else in single quotes. */
const shellWord = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

/** What an apply's body (`sent`) chose beyond the apply itself, by name, as the server's appliedChoices names them: each
 *  parameter named, never its value (one may be a token), its server picks, its overrides. */
const choicesOf = (sent) => (sent && typeof sent === "object" && !Array.isArray(sent) ? Object.entries(sent) : []).flatMap(([key, value]) => {
  if (["grants", "agent_id", "dry_run", "revision", "sha"].includes(key) || value === undefined || value === null) return [];
  if (key !== "parameters" || typeof value !== "object" || Array.isArray(value)) return [key];
  return Object.keys(value).length ? [`parameters (${Object.keys(value).join(", ")})`] : [];
});

/** The --base-url and --data the command was given (`values`), as flags for a line to run against the same server. */
const targetFlags = (values) => ["base-url", "data"].flatMap((name) => (typeof values[name] === "string" ? [` --${name} ${shellWord(values[name])}`] : [])).join("");

/** The line for an apply of `template` that makes another agent from a package that already made one here with the
 *  same parameters: a dry run's plan with `twins` names them and the apply onto the first, with what the request chose
 *  (choicesOf) to send again; an apply that made one anyway (its `duplicate` warning) names the agent it made and how to
 *  archive it. None otherwise. */
function twinLine(answer, sent, values, template) {
  if (!answer || typeof answer !== "object" || typeof template !== "string") return undefined;
  const target = targetFlags(values);
  const plan = answer.plan;
  const twins = plan && plan.action === "create" && Array.isArray(plan.twins) ? plan.twins.filter((one) => typeof one === "string") : [];
  if (twins.length) {
    const choices = choicesOf(sent);
    const again = choices.length ? ` Send this apply's ${choices.join(", ")} again with it, in --body.` : "";
    return `This apply would make another agent from the ${template} template: ${twins.join(", ")} ${twins.length === 1 ? "was" : "were"} already made from it here with these parameters. To run one, run it; to update ${twins.length === 1 ? "it" : "the first"} to the template instead: agentrun template apply ${shellWord(template)} --agent-id ${shellWord(twins[0])} --grant-all${target}${again}`;
  }
  const duplicate = (Array.isArray(answer.warnings) ? answer.warnings : []).some((one) => one?.reason === "duplicate");
  if (!duplicate || typeof answer.agent_id !== "string") return undefined;
  return `Agent ${answer.agent_id} is another agent from the ${template} template: its duplicate warning names the one already here, which an apply with --agent-id updates instead. If you meant to use that one, archive this one: agentrun agents archive ${shellWord(answer.agent_id)}${target}`;
}

/** The line an apply's answer (`applied`) that warns not_granted ends with: the same template applied onto the agent it
 *  made (so no second agent is made) with every MCP tool the package lists granted, on the server this one went to (its
 *  --base-url and --data, from `values`). What the request chose (choicesOf) is named, to send again: an update without
 *  it does not keep it. None for a plan, or an apply that granted what it should. */
function grantLine(applied, sent, values) {
  if (!applied || typeof applied.agent_id !== "string" || typeof applied.template !== "string") return undefined;
  if (!(Array.isArray(applied.warnings) ? applied.warnings : []).some((one) => one?.reason === "not_granted")) return undefined;
  const target = targetFlags(values);
  const choices = choicesOf(sent);
  const again = choices.length ? ` Send this apply's ${choices.join(", ")} again with it, in --body: an apply without them does not keep them.` : "";
  return `Agent ${applied.agent_id} can't call the template's MCP tools it was not granted. To grant them all to it: agentrun template apply ${shellWord(applied.template)} --agent-id ${shellWord(applied.agent_id)} --grant-all${target}${again}`;
}

/** The line a failed start ends with: its key, to send it again with and get the run it may have made, never a second. */
const keyLine = (key) => `This start's Idempotency-Key is ${key}: send it again with --idempotency-key ${key} to get the run it may have started rather than a second one.`;

/** How long a start already refused waits to learn whether its agent is there (sayNoAgent). */
const AGENT_READ_MS = 10_000;

/** After a start (`req`, POST /agents/{agent_id}/runs) the server answered 404, its error already on stderr: whether its
 *  agent is there, asked once (GET /agents/{agent_id}, never sent again, AGENT_READ_MS at most, or `within` ms), and one line
 *  when it is not (noAgentThere). `from` is the command it is said for: `{ say, flags }`, flags targetFlags'. True when it
 *  said so: no run was started, so the caller leaves its keyLine out. Nothing is said when the agent is there, or when the read gives no answer to that: refused for another reason (a key that may
 *  not read agents), late or cut off. Only for a start sent once: after a second try the first may have been taken. */
async function sayNoAgent(client, req, { say, flags }, within = AGENT_READ_MS) {
  const path = /^\/agents\/([^/?]+)(?=\/runs(?:\?|$))/.exec(req.path);
  if (!path) return false;
  let refused;
  const quiet = { ...client, refused: (response, bytes) => ((refused = refusalOf(response, bytes)), 1) };
  await request(quiet, { method: "GET", path: path[0], headers: {}, retryable: true, signal: AbortSignal.timeout(timerMs(Math.max(1, Math.min(AGENT_READ_MS, within)))) });
  const none = refused && noAgentThere(decodeURIComponent(path[1]), refused);
  if (none) client.io.stderr.write(`${say}: ${none} \`agentrun agents list${flags}\` shows the ids: give one of them instead.\n`);
  return Boolean(none);
}

/** `runs start` without --wait: the start sent as `send` sends it (a gateway's 5xx or a server restarting waited out
 *  under its key, as request does for a keyed request), and a start that fails ends with its key (keyLine) on stderr. A
 *  404 whose agent is not there says that in the key's place (sayNoAgent, `from`). A bare 404 to the only try says no key. */
async function keyedStart(client, req, from) {
  const key = req.headers[IDEMPOTENCY_KEY];
  try {
    const { response, bytes, code, status, resent, bare } = await request(client, req);
    if (code === undefined) return printed(client, req, response, bytes);
    const none = status === 404 && !resent && (await sayNoAgent(client, req, from));
    // A bare 404 to the only try (bareNotFound) is a refusal: no run to get with the key.
    if (key !== undefined && !none && !(bare && !resent)) client.io.stderr.write(`${keyLine(key)}\n`);
    return code;
  } catch (error) {
    if (error instanceof Exit && key !== undefined) error.message = `${error.message}\n${keyLine(key)}`;
    throw error;
  }
}

/** `runs start --attach PATH`: each file uploaded in one request (POST /files?path=NAME&sha256=HASH, its bytes the
 *  body), named by its last part (a run's files land at inputs/NAME), its file_id added to the JSON body's file_ids
 *  after any the body names. Each upload's Idempotency-Key is a hash of `seed` (the start's key, or its trigger
 *  firing's id, the firing's start taking no key of its own), the file's place and its bytes' sha256: the same command
 *  sent again with the same key or firing uploads each file once, and the upload's key stays well under the server's
 *  255 characters however long the start's. `{ body }`, or `{ code }` once an upload was refused (its error on
 *  stderr), no run started. An upload's bare 404 is said as one to the start it is for (`start`, its path). */
async function attached(client, body, type, files, seed, start) {
  if (!JSON_TYPE.test(type)) throw usageError(`--attach adds to the JSON body's file_ids, and this body is ${type}.`);
  const object = body === undefined ? {} : jsonOf(body).value;
  if (object === null || typeof object !== "object" || Array.isArray(object)) throw usageError("--body is not a JSON object, so --attach cannot add to its file_ids.");
  if (object.file_ids !== undefined && !Array.isArray(object.file_ids)) throw usageError("--body's file_ids is not a list, so --attach cannot add to it.");
  const names = new Set();
  const read = files.map((file) => {
    const name = basename(file);
    if (names.has(name)) throw usageError(`--attach: two files are named ${name}, and a run's files land at inputs/NAME.`);
    names.add(name);
    try {
      return { file, name, bytes: readFileSync(file) };
    } catch (error) {
      throw usageError(`--attach ${file} cannot be read (${error.code}).`);
    }
  });
  const ids = [...(object.file_ids ?? [])];
  const uploads = { ...client, bareNotFound: (_method, _path, response, answer) => client.bareNotFound("POST", start, response, answer) };
  for (const [i, { file, name, bytes }] of read.entries()) {
    const up = await uploaded(uploads, name, bytes, seed, i);
    if (up.code !== undefined) return client.io.stderr.write(`--attach ${file} was not uploaded; no run was started.\n`), { code: up.code };
    if (up.id === undefined) return client.io.stderr.write(`--attach ${file}: the server's answer names no file_id; no run was started.\n`), { code: 1 };
    ids.push(up.id);
  }
  return { body: JSON.stringify({ ...object, file_ids: ids }) };
}

/** `bytes` uploaded in one request as the file `name` (POST /files?path=NAME&sha256=HASH). With `seed`, its
 *  Idempotency-Key is a hash of the seed, its place `i` among the command's files and its bytes' sha256 (attached's
 *  rule), so the same command sent again uploads it once. `{ id }`, its file_id; `{}` when the answer names none;
 *  `{ code }` once it was refused, its error on stderr. team run uploads its results with it too (team.mjs). */
async function uploaded(client, name, bytes, seed, i = 0) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const query = new URLSearchParams({ path: name, sha256 });
  const headers = seed === undefined ? {} : { [IDEMPOTENCY_KEY]: `attach-${createHash("sha256").update(`${seed}\n${i}\n${sha256}`).digest("hex")}` };
  const up = await request(client, { method: "POST", path: `/files?${query}`, headers, body: bytes, type: "application/octet-stream" });
  if (up.code !== undefined) return { code: up.code };
  // The answer is the file as reserved and where its bytes go ({file, upload}); one-step, its bytes already arrived.
  const id = jsonOf(up.bytes)?.value?.file?.file_id;
  return typeof id === "string" && id ? { id } : {};
}

/** `fs ls`: the answer as `send` prints it; and when the server's list stopped short (`truncated`: past 2,000 files, or
 *  16 folders deep), a line on stderr that says so and how to list one folder, since a cut list shows no sign of it. */
async function diskListed(client, req) {
  const { response, bytes, code } = await request(client, req);
  if (code !== undefined) return code;
  const done = printed(client, req, response, bytes);
  const answer = JSON_TYPE.test(response.headers.get("content-type") ?? "") ? jsonOf(bytes)?.value : undefined;
  if (answer?.truncated === true) client.io.stderr.write("agentrun fs ls: the list stopped at 2,000 files or 16 folders deep (truncated). List one folder with --under, such as --under desk or --under agents/<agent>.\n");
  return done;
}

/** How long `runs stop` reads the run for once its stop is taken, and how often. */
const STOP_SETTLE_MS = 10_000;
const STOP_POLL_MS = 250;

/** `runs stop RUN_ID`: the server answers with the run as it reads when the stop is taken, and the run's runner applies
 *  the stop a few seconds later, so a stopped turn's answer said `working`. When it does, the run is read again every
 *  STOP_POLL_MS until it leaves `working`, for STOP_SETTLE_MS at most, and the answer is printed with the status and
 *  state it settled on (`input_required` for a run that takes messages, `cancelled` for a TUI pane's), or with status
 *  `stopping` when it still had not by then. A read that fails is read again until the bound. Any other answer (no turn
 *  stopped, a refusal) is printed as the server gave it. */
async function stopAndSettle(client, req, runId) {
  const { response, bytes, code } = await request(client, req);
  if (code !== undefined) return code;
  const answer = !req.raw && JSON_TYPE.test(response.headers.get("content-type") ?? "") ? jsonOf(bytes)?.value : undefined;
  if (answer?.stopped !== true || answer.status !== "working") return printed(client, req, response, bytes);
  const until = Date.now() + STOP_SETTLE_MS;
  let settled;
  while (!settled && Date.now() < until) {
    await pause(STOP_POLL_MS);
    try {
      const read = await client.fetch(`/runs/${encodeURIComponent(runId)}`, { method: "GET", headers: new Headers(req.headers), signal: AbortSignal.timeout(timerMs(Math.max(1, until - Date.now()))) });
      const run = read.ok ? jsonOf(Buffer.from(await read.arrayBuffer()))?.value : undefined;
      if (typeof run?.status === "string" && run.status !== "working") settled = { status: run.status, state: run.state };
    } catch {
      // Read again until the bound: the stop was taken, and its answer is printed either way.
    }
  }
  const value = { ...answer, ...(settled ?? { status: "stopping" }) };
  client.io.stdout.write(client.io.stdout.isTTY ? `${JSON.stringify(value, null, 2)}\n` : `${JSON.stringify(value)}\n`);
  return 0;
}

/** `runs start AGENT_ID ... --wait`: the start, then the run waited for (waitRun). Sending starts is bounded by
 *  --timeout, which the wait then has what is left of, else by START_MS. The answer to a start already sent is waited
 *  for up to START_ANSWER_MS from the command's start when --timeout is shorter: the server may have made the run
 *  before answering, and a start given up on names no run. A start the server refuses as one to send again
 *  (retryAfterOf: `retryable: true`, such as a run still starting, a busy store or an install restarting, or a 409
 *  `idempotency_in_progress`) is sent again with the same body and the same Idempotency-Key, after the wait it names
 *  (else 2 s), backing off, until that bound: the server answers a retry with the run it started, never a second one.
 *  Past the bound it exits 1 naming the key, and the run when the refusal named one. A wait that ended past the bound (the
 *  process was suspended) is not followed by a try. A start whose connection closed before its answer (CLOSED_MID_ANSWER:
 *  the server may have taken it) is sent again the same way, after the backoff. Any other failure is not: before any
 *  answer (no server reached, a failed TLS handshake) it is exit 3 at once; after one, it gives up naming the key. The key is
 *  --idempotency-key's, else one made once for this command; a trigger firing's start (`trigger_firing` in the body)
 *  gets none made, the firing being its key (createRun refuses one with it, 422, and a key given is sent as given).
 *  `waiting`: waitRun's options (`turnEnd`). A 404 to the first try says, in the key's place, when the agent is not there (sayNoAgent, `from`). */
async function startAndWait(client, req, agentId, timeout, waiting, from) {
  const { io } = client;
  const began = Date.now();
  const bound = timeout ?? START_MS;
  const deadline = began + bound;
  const answered = began + Math.max(bound, START_ANSWER_MS);
  const firing = req.body === undefined ? undefined : jsonOf(req.body)?.value?.trigger_firing;
  const key = req.headers[IDEMPOTENCY_KEY] ?? (firing === undefined ? randomUUID() : undefined);
  const headers = key === undefined ? req.headers : { ...req.headers, [IDEMPOTENCY_KEY]: key };
  const firingId = typeof firing?.firing_id === "string" && /^[\x21-\x7e]{1,256}$/.test(firing.firing_id) ? firing.firing_id : undefined;
  const same = key !== undefined ? "Idempotency-Key" : "trigger firing";
  const again = `look for it with \`agentrun runs list --agent ${agentId}\`, or start it again ${key !== undefined ? `with --idempotency-key ${key}` : `with the same trigger_firing${firingId ? ` (firing ${firingId})` : ""}`} to get that run rather than a second one.`;
  let reached = false;
  // Waiting for a slot with no --timeout: each start's answer is waited for as the first one's was, not to a bound.
  let slotted = false;
  for (let tries = 1; ; tries++) {
    const left = slotted ? START_ANSWER_MS : Math.max(1, answered - Date.now());
    const started = await request(client, { ...req, headers, retryable: true, signal: AbortSignal.timeout(timerMs(left)) });
    if (started.late) {
      const said = `The server did not answer the start within ${(slotted ? left : answered - began) / 1000} s; it may have started the run: ${again}`;
      if (timeout === undefined) throw new Exit(3, said);
      return io.stderr.write(`${said}\n`), 1;
    }
    if (started.dropped) {
      // Only the cause's code: a fetch error's message can quote a header, the token's among them.
      const cause = started.dropped?.cause?.code ?? started.dropped?.name;
      if (!CLOSED_MID_ANSWER.has(cause)) {
        if (!reached) throw client.unreachable(started.dropped);
        throw new Exit(3, `The start could not be sent again (${cause}), ${tries} tries in ${Math.round((Date.now() - began) / 1000)} s; the run may already be running: ${again}`);
      }
      // A connection closed mid-answer was made: the server may hold the start, so a later failure names the key.
      reached = true;
      const wait = backoff(tries);
      const over = () => {
        throw new Exit(3, `The connection closed before the server answered the start (${cause}), ${tries} tries in ${Math.round((Date.now() - began) / 1000)} s; the run may already be running: ${again}`);
      };
      if (Date.now() + wait >= deadline) return over();
      io.stderr.write(`The connection closed before the server answered the start (${cause}); sending it again in ${wait / 1000} s with the same ${same}.\n`);
      await pause(wait);
      if (Date.now() >= deadline) return over();
      continue;
    }
    reached = true;
    if (started.retryAfterMs !== undefined) {
      const wait = backoff(tries, started.retryAfterMs);
      // At the concurrency limit the start waits for a free slot until --timeout, with none for as long as it takes, as
      // the run's own wait does: each wait the one the 429 asks for (Retry-After), backing off to 30 s at most.
      const slot = started.response.status === 429 && jsonOf(started.bytes)?.value?.error?.details?.reason === CONCURRENCY_LIMIT;
      const until = slot && timeout === undefined ? Infinity : deadline;
      const over = () => {
        const code = client.refused(started.response, started.bytes);
        const runId = namedRunOf(started.bytes);
        const named = runId === undefined ? "" : ` The server named its run ${runId}: wait for it with \`agentrun runs wait ${runId}\`.`;
        io.stderr.write(`The server still had not started the run after ${Math.round((Date.now() - began) / 1000)} s (${tries} tries); the run may already be running: ${again}${named}\n`);
        return code;
      };
      if (Date.now() + wait >= until) return over();
      io.stderr.write(slot
        ? `At the concurrency limit (${limitOf(started.bytes)}); sending the start again in ${wait / 1000} s with the same ${same}, until a run ends and frees a slot.\n`
        : `The server has not started the run yet (${started.response.status} ${reasonOf(started.bytes)}); sending the start again in ${wait / 1000} s with the same ${same}.\n`);
      slotted = slot && timeout === undefined;
      await pause(wait);
      if (Date.now() >= until) return over();
      continue;
    }
    if (started.code !== undefined) {
      const none = started.status === 404 && tries === 1 && (await sayNoAgent(client, req, from, timeout === undefined ? undefined : deadline - Date.now()));
      if (key !== undefined && !none && !(started.bare && tries === 1 && !started.resent)) io.stderr.write(`${keyLine(key)}\n`);
      return started.code;
    }
    const run = jsonOf(started.bytes)?.value;
    if (!runIdOk(run?.run_id)) return io.stderr.write("The server's answer to the start names no usable run_id.\n"), 1;
    const named = () => io.stderr.write(`Run ${run.run_id} was started and goes on: wait for it with \`agentrun runs wait ${run.run_id}\`.\n`);
    return waitRun(client, run.run_id, timeout === undefined ? undefined : Math.max(1, timeout - (Date.now() - began)), undefined, named, waiting);
  }
}

/** The reason a 429 names when the start is over the account's concurrency limit (hosted's), which a run's end frees. */
const CONCURRENCY_LIMIT = "concurrency_limit_exceeded";

/** The runs in flight and the limit a concurrency 429 names (`details.in_flight`, `details.limit`), as words. */
function limitOf(bytes) {
  const { in_flight: count, limit } = jsonOf(bytes)?.value?.error?.details ?? {};
  return Number.isInteger(count) && Number.isInteger(limit) ? `${count} of ${limit} runs in flight` : "every slot in use";
}

/** A refusal's reason for these words: its `details.reason`, else its code; a plain word or "retryable". */
function reasonOf(bytes) {
  const error = jsonOf(bytes)?.value?.error;
  const reason = error?.details?.reason ?? error?.code;
  return typeof reason === "string" && /^[a-z_]{1,64}$/.test(reason) ? reason : "retryable";
}

/** The run a refusal names (`details.run_id`, else `run_id`), when it is a usable run id of plain characters (it goes to a terminal). */
function namedRunOf(bytes) {
  const error = jsonOf(bytes)?.value?.error;
  const runId = error?.details?.run_id ?? error?.run_id;
  return runIdOk(runId) && /^[\w.:-]{1,128}$/.test(runId) ? runId : undefined;
}

/** A hand-written command of LOCAL: its flags and arguments checked, then its `run`, with this module's custody of the
 *  token (targetOf, BAD_HEADER) and its requests (clientOf, request). */
async function local(entry, argv, env, io) {
  const { values, positionals } = parse(argv, { ...GLOBAL, ...entry.options }, entry.command);
  if (values.help) return io.stdout.write(`${helpOf(entry, entry.help)}\n`), 0;
  const args = positionals.slice(entry.command.length);
  const count = entry.pathParams.length;
  // An entry whose arguments a flag can stand in for (`harness install --recipe FILE`) takes none too; its run checks.
  // An entry that passes its arguments to a program of its own (`codex resume`, `codex -- ARGS`) takes any number.
  if (!entry.restArgs && args.length !== count && !(entry.argsOptional && args.length === 0)) {
    if (["claude", "pi", "grok", "muse"].includes(entry.command[0])) {
      throw usageError(`${usageOf(entry)} takes no arguments. For a first message, use --task "...".`);
    }
    throw argumentError(entry, args, helpOf(entry, entry.help));
  }
  // startAndWait, keyedStart and uploaded are `runs start` (with --wait or not) and --attach's upload, for a command that
  // starts runs of its own (team run): the same paths, never a copy of them, their words naming that command (`from`).
  const from = { say: `agentrun ${entry.command.join(" ")}`, flags: targetFlags(values) };
  const cli = { fail: (code, message) => new Exit(code, message), baseOf, targetOf, localToken, clientOf, request, privateFile, alive, BAD_HEADER, startAndWait: (client, req, agentId, timeout, waiting) => startAndWait(client, req, agentId, timeout, waiting, from), keyedStart: (client, req) => keyedStart(client, req, from), uploaded };
  if (io.stdin?.isTTY && ["codex", "claude", "pi", "grok", "muse"].includes(entry.command[0])) cli.request = terminalRequest();
  // How many of `args` came before `--`: a command that passes words on reads those it is to judge itself.
  const dash = argv.indexOf("--");
  const plain = dash < 0 ? args.length : Math.max(0, args.length - (argv.length - dash - 1));
  return entry.run({ values, args, plain, env, io, cli });
}

/** An external command's name: one plain word, so agentrun-NAME is a file in a folder of PATH, never a path below one. */
const EXTERNAL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The extensions a program has on Windows, tried in this order (.bat and .cmd to refuse them by name: external). */
const WINDOWS_PROGRAMS = [".com", ".exe", ".bat", ".cmd"];

const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The program agentrun-NAME: the first regular file of that name this user may run, in PATH's folders in order. A
 *  relative or empty entry means the working directory, which any checkout can fill, so it is never searched. On
 *  Windows, which has no execute bit, it is agentrun-NAME with .com, .exe, .bat or .cmd, in that order in each folder
 *  (its file names match in any case there); PATHEXT is not read. `platform` is for the tests; the paths are this
 *  machine's. */
export function externalOf(name, env, platform = process.platform) {
  if (!EXTERNAL_NAME.test(name) || RETIRED.has(name.toLowerCase())) return undefined;
  const stem = `agentrun-${name}`;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try {
      if (platform === "win32") {
        const found = WINDOWS_PROGRAMS.map((ext) => join(dir, `${stem}${ext}`)).find(isFile);
        if (found !== undefined) return found;
        continue;
      }
      const file = join(dir, stem);
      if (!isFile(file)) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not there, or not one this user may run: the next folder.
    }
  }
  return undefined;
}

/** `file` run with `args`: no shell, this process's stdin, stdout and stderr, and its exit code, or 128 plus the number
 *  of the signal that ended it. A signal sent to this process is passed on to it, and this process waits for it rather
 *  than end first. A terminal's Ctrl-C or Ctrl-\ goes to its whole process group, so the command gets that one twice,
 *  from the terminal and from here, as under foreground-child: the cost of never swallowing one sent to agentrun alone.
 *  On Windows a Ctrl-C reaches every process on the console and Node's kill ends a process outright, so there it is only
 *  held. `platform` is for the tests. */
export function external(file, args, env, io, platform = process.platform) {
  // Node runs a .bat or .cmd only through cmd.exe, which reads the arguments again (% expands; " ^ & | < > ! are its
  // own), and no quoting holds for every argument: none is run.
  if (platform === "win32" && /\.(?:bat|cmd)$/i.test(file)) {
    io.stderr.write(`${file} is a batch file, which Node runs only through cmd.exe, and cmd.exe would read the arguments again: agentrun runs no command through a shell. Run it yourself, or install ${win32.basename(file).replace(/\.(?:bat|cmd)$/i, "")}.exe.\n`);
    return Promise.resolve(126);
  }
  return new Promise((resolve) => {
    let child;
    // The handlers are on before the command starts: it may print, and be sent a signal for it, before this process runs
    // again after the spawn. A signal's handler runs only once this turn is over, so `child` is set by then.
    const pass = (signal) => child?.kill(signal);
    const handlers = [["SIGINT", platform === "win32" ? () => {} : pass], ["SIGQUIT", pass], ["SIGTERM", pass], ["SIGHUP", pass]];
    for (const [signal, handler] of handlers) process.on(signal, handler);
    let done = false;
    const end = (code) => {
      if (done) return;
      done = true;
      for (const [signal, handler] of handlers) process.off(signal, handler);
      resolve(code);
    };
    try {
      child = spawn(file, args, { stdio: "inherit", env, shell: false });
    } catch (error) {
      io.stderr.write(`Cannot run ${file} (${error.code ?? error.name}).\n`);
      return end(126);
    }
    child.once("error", (error) => {
      io.stderr.write(`Cannot run ${file} (${error.code ?? error.name}).\n`);
      end(error.code === "ENOENT" ? 127 : 126);
    });
    child.once("exit", (code, signal) => end(code ?? 128 + (osConstants.signals[signal] ?? 0)));
  });
}

async function run(argv, env, io) {
  const [noun, verb] = words(argv);
  if (noun === undefined || noun === "help") return io.stdout.write(`${HELP(await served(argv, env))}\n`), 0;
  if (noun === "api") return api(argv, env, io);
  if (noun === WAIT.command[0] && verb === WAIT.command[1]) return wait(argv, env, io);
  // A command's own verb first (deploy rollback), then the command of one word (deploy, its verb being its argument).
  const own = LOCAL.find((e) => e.command[0] === noun && e.command[1] === verb) ?? LOCAL.find((e) => e.command[0] === noun && e.command.length === 1);
  if (own) return local(own, argv, env, io);
  const entries = COMMANDS.filter((entry) => entry.command[0] === noun);
  const listed = [...entries, ...LOCAL.filter((e) => e.command[0] === noun), ...(noun === WAIT.command[0] ? [WAIT] : [])];
  if (!listed.length) {
    // No command of the CLI's own: agentrun-NAME from PATH, when NAME is the first argument, with every argument after it.
    const file = argv[0] === noun ? externalOf(noun, env) : undefined;
    if (file) return external(file, argv.slice(1), env, io);
    throw usageError(`agentrun has no command ${noun}.\n\n${HELP()}`);
  }
  const entry = entries.find((e) => e.command.length === 1 || e.command[1] === verb);
  if (entry) return command(entry, argv, env, io);
  if (verb === undefined) return io.stdout.write(`${nounHelp(noun, listed, await served(argv, env))}\n`), 0;
  throw usageError(`agentrun ${noun} has no verb ${verb}.\n\n${nounHelp(noun, listed)}`);
}

/** `entry`, a hand-written command, run as main runs one of LOCAL: for a test whose entry is bound to what it injects
 *  (share.mjs shareOf's opener). Its exit code, a refusal's message on stderr. */
export async function runLocal(entry, argv, env, io) {
  try {
    return await local(entry, argv, env, io);
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    io.stderr.write(`${error.message}\n`);
    return error.code;
  }
}

export async function main(argv, env = process.env, io = process) {
  // A reader that stops early (`| head`) closes stdout: the command ends quietly, as it would have. Stdout is written only
  // once a request succeeded (or for help), so that is exit 0. Any other write error still throws.
  io.stdout.on("error", (error) => {
    if (error.code !== "EPIPE") throw error;
    process.exit(0);
  });
  const direct = throughProxy(env);
  try {
    return await run(argv, env, io);
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    io.stderr.write(`${error.message}\n`);
    return error.code;
  } finally {
    direct();
  }
}
