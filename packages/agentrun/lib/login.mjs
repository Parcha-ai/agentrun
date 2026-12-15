// The commands that take a secret, from stdin and never from the command line: `login` (the token for a server, checked
// and kept in the config file, or one a device sign-in ends with: device.mjs; with --share, the token for a share host,
// kept in the file's own `share` entry, which no other command reads) and `logout`. No command writes a key or any other secret to the server: those are set in
// the console, signed in, and the server refuses the token on them (secret-writes.ts). A secret is never in argv, so
// never in shell history or `ps`, and never in any output or error. Each command is `{ command, pathParams, summary,
// route?, help, options, run }`; cli.mjs runs it with `{ values, args, env, io, cli }`, where `cli` is its own
// `{ fail, baseOf, targetOf, clientOf, request, BAD_HEADER }`: the token's custody and the requests are its.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { SignInError, callerAnswer, capabilitiesOf, deviceOffer, deviceSignIn } from "./device.mjs";
import { canOpen, launchOpener } from "./service.mjs";
import { CLI_USER_AGENT } from "./own.mjs";
import { CLOUD_URL, consoleOf, entitlementLine, shareBase, toUrl } from "./target.mjs";

/** The config file `login` writes and every command reads (cli.mjs's targetOf, which refuses it unless it is a private
 *  file of this user's): $XDG_CONFIG_HOME/agentrun/config.json, else
 *  ~/.config/agentrun/config.json. */
export const configFileOf = (env) => join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentrun", "config.json");

/** Everything on stdin, refused when stdin is a terminal: what is typed there is shown on it. */
async function readSecret(io, fail, what, how) {
  if (io.stdin.isTTY) throw fail(2, `${what} is read from stdin, never typed on a terminal or given as an argument: ${how}.`);
  const chunks = [];
  for await (const chunk of io.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

/** The forms a server that echoes what it was sent quotes a secret in: as it is, JSON-escaped and URL-encoded. */
const formsOf = (secret) => [...new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])].sort((a, b) => b.length - a.length);

/** A second line against a server that echoes what it was sent (the first: a refusal's body is never printed): what
 *  cuts each secret's copies in those three forms, at any length. `text(string)` cuts them from a text, and
 *  `value(json)` from a JSON value's strings and keys only, so the value printed again is still JSON, its structure and
 *  every other value as they were. Two keys the cut makes one are kept apart. It is no guard against a server that
 *  means to hand a secret back, which can encode it any other way: a secret goes only to a server it is meant for. */
function scrubberOf(secrets) {
  const forms = [...new Set(secrets.filter(Boolean).flatMap(formsOf))].sort((a, b) => b.length - a.length);
  const text = (string) => forms.reduce((at, form) => at.split(form).join("[hidden]"), string);
  const value = (node) => {
    if (typeof node === "string") return text(node);
    if (Array.isArray(node)) return node.map(value);
    if (node === null || typeof node !== "object") return node;
    // No prototype, so every key is the object's own, __proto__ and constructor as much as any; JSON.stringify prints
    // it as it would a plain object.
    const out = Object.create(null);
    for (const [key, child] of Object.entries(node)) {
      let name = text(key);
      for (let n = 2; Object.hasOwn(out, name); n++) name = `${text(key)} (${n})`;
      out[name] = value(child);
    }
    return out;
  };
  return { text, value };
}

/** `io` with the secrets cut from what goes to stderr, which carries only this CLI's own lines. */
const quietStderr = (io, scrub) => ({ ...io, stderr: { isTTY: io.stderr.isTTY, write: (chunk) => io.stderr.write(scrub.text(String(chunk))) } });

/** The string values of a secret route's JSON body, but for its public fields (`publicFields`, full paths such as
 *  `auth.type`, or `scopes.[]` for each item of a list, from the table), or the whole body when it is not JSON: the secrets to cut from what is printed. A value
 *  under a map (a header's, a tool key field's) is never public, whatever its key. */
function secretsOf(body, publicFields = []) {
  const text = body === undefined ? "" : String(body);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return [text];
  }
  const open = new Set(publicFields.map((field) => JSON.stringify(field.split("."))));
  const found = [];
  const walk = (node, path) => {
    if (typeof node === "string") return void (open.has(JSON.stringify(path)) || found.push(node));
    if (node && typeof node === "object") for (const [key, child] of Object.entries(node)) walk(child, Array.isArray(node) ? [...path, "[]"] : [...path, key]);
  };
  walk(value, []);
  return found;
}

/** A refusal's exit code: 4 for the token refused (401, 403), 5 for an operation the server does not offer here (501),
 *  1 for any other. */
/** Whether `bytes` is an agents list (GET /agents' answer: `agents` an array, `next_cursor` there): the only 200 that
 *  shows a key was checked (login's token check, whoami). */
export function isAgentsList(bytes) {
  try {
    const list = JSON.parse(bytes.toString("utf8"));
    return Array.isArray(list?.agents) && "next_cursor" in list;
  } catch {
    return false;
  }
}

export const refusalExit =(status) => (status === 401 || status === 403 ? 4 : status === 501 ? 5 : 1);

/** A secret write refused 403 is the token refused one (the server's secret-writes.ts): say where one is made. */
const secretWriteForbidden = () => " A secret is saved, replaced or removed only from the owner's signed-in session in the console; the API token can't write one.";

/** Login's check of a token refused 403: the server knows the token but does not allow it the check. Where the refusal
 *  names the scopes the check needs (`details.required_scope`, as a hosted install names them: one, or several joined by
 *  " or " or commas), they are named, each only when it is plain (letters, digits and `_.:*-`, at most 64) and holds no
 *  6 characters of the token (an escaped or encoded form of it holds `%` or `\`, which no scope does); else none is. */
function checkForbidden(error, secrets) {
  const wanted = error?.details?.required_scope;
  const scopes = typeof wanted === "string" ? wanted.trim().split(/\s+or\s+|\s*,\s*/) : [];
  const quotes = (scope) => [...Array(Math.max(scope.length - 5, 0)).keys()].some((i) => secrets.some((secret) => secret?.includes(scope.slice(i, i + 6))));
  const plain = scopes.length > 0 && scopes.length <= 8 && scopes.every((scope) => /^[A-Za-z0-9_.:*-]{1,64}$/.test(scope) && !quotes(scope));
  if (!plain) return " The token is not allowed this check, and the server named no scope that can be shown.";
  const named = scopes.length === 1 ? `the scope ${scopes[0]}` : `one of the scopes ${scopes.join(", ")}`;
  return ` The token lacks the scope this check needs: it must hold ${named}. Make a key that holds it, or sign in with a device code (agentrun login --to URL) where the server offers one.`;
}

/** A client for a request that carries a secret: a refusal prints the status, the error's code when it is one, and a
 *  message of this CLI's own, never the server's answer, which could quote the secret. What it does print has every
 *  copy of `secrets` cut: `scrub`, which cli.mjs's send applies to a JSON answer's value before it prints it, and to a
 *  text answer's text. `forbidden(error, secrets)` is what a 403 adds, in this CLI's words for the request refused: by
 *  default a secret write's. */
function secretClient(clientOf, target, io, secrets, forbidden = secretWriteForbidden) {
  const scrub = scrubberOf(secrets);
  const client = clientOf(target, quietStderr(io, scrub));
  return {
    ...client,
    scrub,
    refused(response, bytes) {
      let error;
      try {
        error = JSON.parse(bytes.toString("utf8"))?.error;
      } catch {
        error = undefined;
      }
      const code = error?.code;
      const named = typeof code === "string" && /^[a-z_]+$/.test(code) ? ` ${code}` : "";
      const what = response.status === 501 ? "The server does not offer it here" : "The server refused it";
      // A 403 is said in this CLI's own words for the request it refused, since the server's are not shown: a workspace
      // that lacks an entitlement by that line alone, any other 403 by `forbidden`'s.
      const unentitled = entitlementLine(target.base, response.status, error);
      const where = response.status === 403 && !unentitled ? forbidden(error, secrets) : "";
      client.io.stderr.write(`${what}: ${response.status}${named}. Its answer is not shown, since it could quote the secret sent.${where}\n`);
      if (unentitled) client.io.stderr.write(`${unentitled}\n`);
      return refusalExit(response.status);
    },
  };
}

/** cli.mjs's client for a generated command or an `api` call whose body goes to a secret route, with that route's
 *  public fields. */
export const guarded = (clientOf, target, io, body, publicFields) => secretClient(clientOf, target, io, secretsOf(body, publicFields));

/** The folder's entries on the disk, so a rename in it outlasts a crash; where a folder cannot be synced, as is. */
function syncFolder(dir) {
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Some filesystems take no fsync of a folder: the file itself is on the disk.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const print = (io, value) => io.stdout.write(`${io.stdout.isTTY ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`);

/** The config file's object as it is, for a login to write its own entry into and keep the rest: `{}` when there is none,
 *  or one that is not a private file of this user's or not a JSON object (no command takes such a file: a login writes
 *  it whole, as it always has). */
function configNow(file, cli) {
  try {
    const value = JSON.parse(cli.privateFile(file) ?? "{}");
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** The share host's entry of the config file (`agentrun login --share`): `{ base_url, api_key }` under `share`, beside
 *  the server's base_url and api_key. Only share.mjs reads it, and its token goes only to the address it was kept with,
 *  so a share host's login never repoints another command and a server's token never reaches a share host. */
const SHARE_ENTRY = "share";

/** The share host's target for `base` (target.mjs shareBase): its API, `<base>/r/v2`, and the token the share entry keeps
 *  for that same address. Refused, exit 4, with the command that signs in, when the entry is for another address or
 *  there is none; `nothing` ends the refusal (what was not done). */
export function shareTargetOf(base, env, cli, nothing) {
  const file = configFileOf(env);
  const how = `agentrun login --share ${base} < TOKEN_FILE`;
  const text = cli.privateFile(file);
  let config;
  try {
    config = text === undefined ? {} : JSON.parse(text);
  } catch {
    throw cli.fail(4, `${file} is not valid JSON; refusing it. ${nothing}`);
  }
  const entry = config?.[SHARE_ENTRY];
  if (entry === null || typeof entry !== "object" || typeof entry.base_url !== "string" || shareBase(entry.base_url) !== base) {
    throw cli.fail(4, `No share host login for ${base}: sign in to it once with \`${how}\` (its token goes in the config file's own share entry, which no other command reads). ${nothing}`);
  }
  if (typeof entry.api_key !== "string" || !entry.api_key || cli.BAD_HEADER.test(entry.api_key) || /\s/.test(entry.api_key)) {
    throw cli.fail(4, `The share entry in ${file} holds no usable token; sign in again with \`${how}\`. ${nothing}`);
  }
  return { base: `${base}/r/v2`, token: entry.api_key };
}

/** `config` written as the config file, whole: beside it under a name no one could have planted (random, opened only if
 *  it is new, through no link), then moved over it, so a reader never sees half a file, and it is never wider than
 *  0600. Any failure is said plainly, its code alone, and leaves nothing behind. */
function writeConfig(file, config, cli) {
  const temp = join(dirname(file), `.config.json.${randomBytes(8).toString("hex")}.tmp`);
  let made = false;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    chmodSync(dirname(file), 0o700);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    made = true;
    try {
      // Every byte, however few one write takes (a full disk, a quota), and on the disk before it takes the old one's
      // place: the rename never puts half a config where a whole one was.
      const bytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
      for (let at = 0; at < bytes.length; ) {
        const wrote = writeSync(fd, bytes, at, bytes.length - at);
        if (!(wrote > 0)) throw Object.assign(new Error("a write wrote nothing"), { code: "EIO" });
        at += wrote;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    made = false;
    syncFolder(dirname(file));
  } catch (error) {
    throw cli.fail(4, `Cannot write the config file ${file} (${/^E[A-Z]+$/.test(error?.code ?? "") ? error.code : "an error"}); nothing was written.`);
  } finally {
    if (made) rmSync(temp, { force: true });
  }
}

/** `{ base_url, api_key }` in the config file (under `entry`, the share host's, when given), every other entry of it
 *  kept, then its path printed: what every login ends with, whichever way the token came. */
function keep(base, token, env, io, cli, entry) {
  const file = configFileOf(env);
  const login = { base_url: base, api_key: token };
  writeConfig(file, { ...configNow(file, cli), ...(entry ? { [entry]: login } : login) }, cli);
  print(io, entry ? { [entry]: { base_url: base }, config_file: file } : { base_url: base, config_file: file });
  return 0;
}

/** `agentrun login --share URL < FILE`: a share host's token, read from stdin (a share host offers no device sign-in),
 *  checked against its own list of the token's shares (GET <URL>/r/v2/shares), and kept in the share entry. */
async function shareLogin(given, env, io, cli) {
  const base = shareBase(given);
  if (base === undefined) throw cli.fail(2, "--share must be a share host's http or https address with no query, fragment, user or password (an agentrun-serve --share-host).");
  const token = (await readSecret(io, cli.fail, "The share host's token", `agentrun login --share ${base} < FILE`)).trim();
  if (!token) throw cli.fail(2, "stdin holds no token: one line, the token alone.");
  if (cli.BAD_HEADER.test(token) || /\s/.test(token)) throw cli.fail(4, "The token is not a valid header value (it holds a space, a line break, a control character or a character outside Latin-1); nothing was written.");
  const client = secretClient(cli.clientOf, { base: `${base}/r/v2`, token }, io, [token], checkForbidden);
  client.unreachable = (error) => cli.fail(3, `Cannot reach the share host at ${base} (${error?.cause?.code ?? error?.name}); nothing was written.`);
  const checked = await cli.request(client, { method: "GET", path: "/shares", headers: {} });
  if (checked.code !== undefined) {
    client.io.stderr.write(`${checked.code === 4 ? `The share host at ${base} refused the token` : `The share host at ${base} did not take the check`}; nothing was written.\n`);
    return checked.code;
  }
  // The answer must be the token's own list of shares: a 200 from another route or another kind of server checks nothing.
  let list;
  try {
    list = JSON.parse(checked.bytes.toString("utf8"));
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list?.shares) || list.quota === null || typeof list.quota !== "object") {
    client.io.stderr.write(`${base} answered the check with ${checked.response.status}, not a share host's list of shares; nothing was written.\n`);
    return 1;
  }
  return keep(base, token, env, io, cli, SHARE_ENTRY);
}

/** Opens `url` in this machine's browser as `agentrun open` does, where one opens (not in CI, a display on Linux): true
 *  once the opener started. */
const browse = (url, env, platform = process.platform) => canOpen(env, platform) && launchOpener(platform === "darwin" ? "open" : "xdg-open", [url], env);

/** A server's word printed on a line of this CLI's: no control character (nothing it answers moves the terminal), and short. */
const printable = (text) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 200);

/** Who a device sign-in's new token signed in as, for its last line: the workspace GET /caller names with the token,
 *  where the server's capabilities say it serves the route; else, or when its answer names none, the server. */
async function signedInAs(base, token, capabilities) {
  const workspace = capabilities?.features?.caller === true ? callerIn(await callerAnswer(base, token))?.workspace : undefined;
  return workspace ? `${printable(workspace.name)} (${printable(workspace.id)})` : new URL(base).origin;
}

export const LOGIN = {
  command: ["login"],
  pathParams: [],
  summary: "Sign in to a server, with a device code when it offers one, else a token read from stdin, and keep the token with the server's address in the config file",
  route: "GET /capabilities, then its device sign-in and GET /caller where it serves it; else GET /agents?limit=1, to check a token from stdin",
  help: [
    ["--to URL|cloud", `the server, /v2 added when its address's path holds none; cloud is AgentRun cloud (AGENTRUN_CLOUD_URL, else ${CLOUD_URL}). When its capabilities offer a device sign-in, prints an address and a code to approve there, opens it where a browser opens, and on success names the workspace signed in to; else reads the token from stdin`],
    ["--base-url URL", "the server, /v2 added as for --to (default AGENTRUN_BASE_URL); the token from stdin, or on a terminal a device sign-in when the server offers one"],
    ["--share URL", "a share host (agentrun share RUN --to URL publishes there): its token from stdin, checked at URL/r/v2/shares and kept in the config file's own share entry; the server's address and token stay as they are"],
    ["(stdin)", "the token: agentrun login --base-url URL < FILE"],
  ],
  options: { to: { type: "string" }, share: { type: "string" } },
  async run({ values, env, io, cli }) {
    if (values.share !== undefined) {
      if (values.to !== undefined || values["base-url"] !== undefined) throw cli.fail(2, "agentrun login --share signs in to a share host alone: --share, or --to / --base-url for a server, not both.");
      return shareLogin(values.share, env, io, cli);
    }
    if (values.to !== undefined && values["base-url"] !== undefined) throw cli.fail(2, "agentrun login takes the server once: --to or --base-url, not both.");
    const named = values.to !== undefined;
    const flagged = values["base-url"] !== undefined;
    const given = named ? toUrl(values.to, env) : flagged ? values["base-url"] : env.AGENTRUN_BASE_URL;
    if (given === undefined) throw cli.fail(2, "agentrun login needs the server: --to URL, --base-url URL or AGENTRUN_BASE_URL.");
    const base = cli.baseOf(given, named ? "--to" : flagged ? "--base-url" : "AGENTRUN_BASE_URL");
    // The device sign-in for --to, or when stdin is a terminal, which can hold no token.
    if (named || io.stdin.isTTY) {
      try {
        const capabilities = await capabilitiesOf(base);
        const offer = deviceOffer(capabilities, base);
        if (offer) {
          const token = await deviceSignIn(base, offer, io, { open: (url) => browse(url, env) });
          const code = keep(base, token, env, io, cli);
          io.stderr.write(`Signed in to ${await signedInAs(base, token, capabilities)}.\n`);
          return code;
        }
      } catch (error) {
        if (error instanceof SignInError) throw cli.fail(error.code, error.message);
        throw error;
      }
    }
    const token = (await readSecret(io, cli.fail, "The token", "agentrun login --base-url URL < FILE")).trim();
    if (!token) throw cli.fail(2, "stdin holds no token: one line, the token alone.");
    // Refused before it is sent, as every command refuses one: fetch would quote a bad header value in its error.
    if (cli.BAD_HEADER.test(token) || /\s/.test(token)) throw cli.fail(4, "The token is not a valid header value (it holds a space, a line break, a control character or a character outside Latin-1); nothing was written.");
    const client = secretClient(cli.clientOf, { base, token }, io, [token], checkForbidden);
    const checked = await cli.request(client, { method: "GET", path: "/agents?limit=1", headers: {} });
    if (checked.code !== undefined) {
      client.io.stderr.write(`${checked.code === 4 ? `The server at ${base} refused the token` : `The server at ${base} did not take the check`}; nothing was written.\n`);
      return checked.code;
    }
    // A 200 from another route or another server would save a token nothing checked: the answer must be the agents list.
    if (!isAgentsList(checked.bytes)) {
      client.io.stderr.write(`The server at ${base} answered the check with ${checked.response.status}, not an agents list; nothing was written.\n`);
      return 1;
    }
    return keep(base, token, env, io, cli);
  },
};

export const LOGOUT = {
  command: ["logout"],
  pathParams: [],
  summary: "Revoke the key login kept on its server, where the server offers that, then remove the config file login wrote (with --share, the share host's entry alone)",
  route: "DELETE /caller where capabilities.features.caller_revoke says the server serves it, with the kept key",
  help: [["--share", "remove the share host's entry alone (agentrun login --share); the server's address and token stay, nothing is revoked"]],
  options: { share: { type: "boolean" } },
  async run({ values, env, io, cli }) {
    const file = configFileOf(env);
    if (values.share) {
      // Read strictly: a file refused or unreadable as a config may still hold the share token, so it is said, never
      // taken for an empty one.
      const text = cli.privateFile(file);
      let config;
      try {
        config = JSON.parse(text ?? "{}");
      } catch {
        config = undefined;
      }
      if (config === null || typeof config !== "object" || Array.isArray(config)) throw cli.fail(4, `${file} is not a config file login writes (a JSON object); refusing it. Nothing was removed.`);
      const removed = Object.hasOwn(config, SHARE_ENTRY);
      if (removed) {
        delete config[SHARE_ENTRY];
        // The rest written back as a login writes it; nothing left, no file.
        const { base_url: base, api_key: token, ...rest } = config;
        if (base === undefined && token === undefined && !Object.keys(rest).length) rmSync(file, { force: true });
        else writeConfig(file, config, cli);
      }
      print(io, { config_file: file, share: { removed } });
      return 0;
    }
    // The key is revoked on its server first, where that server offers it, and the file goes whatever the answer: a
    // logout always ends this machine's sign-in. The answer is said as it is, so a key that may still open the server is
    // never taken for one revoked.
    const revoke = await revokeOwn(file, cli);
    // Only the file logout read goes: a login that wrote a new one while the revoke waited on the server keeps its own.
    // A file gone by then (another logout removed it) is no replacement: there is nothing left to remove.
    const now = readNow(file, cli);
    const replaced = revoke.read !== undefined && now !== undefined && now !== revoke.read;
    const removed = !replaced && existsSync(file);
    if (!replaced) rmSync(file, { force: true });
    print(io, { config_file: file, removed, revoked: REVOKED.has(revoke.outcome), revoke: revoke.outcome });
    if (revoke.words) io.stderr.write(`${revoke.words}\n`);
    if (replaced) io.stderr.write(`${file} was written by another login while logout ran, so it was left as it is: run agentrun logout again to end that one.\n`);
    return STILL_OPEN.has(revoke.outcome) || replaced ? 1 : 0;
  },
};

/** How long logout's revoke may take, each of its two requests. */
const REVOKE_MS = 10_000;
/** The outcomes after which the key opens nothing on its server: revoked now, or refused there already (a 401). */
const REVOKED = new Set(["revoked", "already_invalid"]);
/** The outcomes after which the key may still open its server: logout exits 1 on them, the file removed all the same. */
const STILL_OPEN = new Set(["refused", "unreachable"]);

/** Stands for a file that is there but refused by the strict read: never equal to any text logout read. */
const REFUSED_FILE = Symbol("refused");

/** The file's text as logout reads it, the same strict read: undefined when there is none, REFUSED_FILE when it is
 *  there but refused (not private, a link). */
function readNow(file, cli) {
  try {
    return cli.privateFile(file);
  } catch {
    return REFUSED_FILE;
  }
}

/** logout's revoke of the key in the config file `file` on the server it names: DELETE /caller (caller/1) with the key,
 *  where that server's capabilities say it serves it (`features.caller_revoke`, read with no key). `{ outcome, words, read }`:
 *  `no_key` (no file, or one with no server and key: nothing to revoke), `revoked` (2xx), `already_invalid` (401: the
 *  key opens nothing there now), `not_offered` (the server offers no revoke, or its capabilities could not be read),
 *  `refused` (any other answer) or `unreachable` (no answer). `words` are this CLI's own, never the server's answer, and
 *  never hold the key. A file refused as a config (not private, not JSON) has its key left unsent: another user could
 *  have written it, server and all. `read`: the file's text the revoke acted on, so logout removes that file
 *  alone. An address that is no http(s) URL is `unreachable`: its key was sent nowhere. */
async function revokeOwn(file, cli) {
  let text;
  let config;
  try {
    text = cli.privateFile(file);
    config = JSON.parse(text ?? "null");
  } catch {
    return { outcome: "no_key", words: `${file} is not a config file login writes; its key was not sent anywhere to revoke.` };
  }
  const read = text;
  const base = typeof config?.base_url === "string" ? config.base_url : undefined;
  const token = typeof config?.api_key === "string" ? config.api_key : undefined;
  if (base === undefined || token === undefined) return { outcome: "no_key", read };
  // An address that is no URL reaches no server: the key was sent nowhere and may still open the one it was made on.
  if (!URL.canParse(base) || !/^https?:$/.test(new URL(base).protocol)) return { outcome: "unreachable", read, words: `Not revoked: the server address in ${file} is not an http(s) URL, so the key was sent nowhere and may still open its server. Revoke it in that server's console, under API keys.` };
  const where = `Revoke it in the console at ${consoleOf(base)}, under API keys.`;
  let offered;
  try {
    offered = (await capabilitiesOf(base))?.features?.caller_revoke === true;
  } catch {
    offered = false;
  }
  if (!offered) return { read, outcome: "not_offered", words: `Not revoked: the server at ${base} offers no revoke to a key, so it still opens the server until it expires. ${where}` };
  if (cli.BAD_HEADER.test(token) || /\s/.test(token)) return { read, outcome: "refused", words: `Not revoked: the key in ${file} is not a valid header value, so it was not sent; if it is a key, it may still open ${base}. ${where}` };
  let response;
  try {
    response = await fetch(`${base}/caller`, { method: "DELETE", redirect: "error", headers: { accept: "application/json", "user-agent": CLI_USER_AGENT, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REVOKE_MS) });
    await response.arrayBuffer();
  } catch (error) {
    return { read, outcome: "unreachable", words: `Not revoked: could not reach the server at ${base} (${error?.cause?.code ?? error?.name}), so the key may still open it. ${where}` };
  }
  if (response.ok) return { read, outcome: "revoked" };
  if (response.status === 401) return { read, outcome: "already_invalid" };
  return { read, outcome: "refused", words: `Not revoked: the server at ${base} answered ${response.status}, so the key may still open it. ${where}` };
}

export const SECRETS = [LOGIN, LOGOUT];

/** The kinds GET /caller answers (caller/1). */
const CALLER_KINDS = new Set(["workspace_key", "personal_key", "session", "server_token", "oauth_grant"]);

/** A caller's `key` or `workspace` as caller/1 gives it: `{id, name}` (strings, nothing else kept), null, else undefined. */
const callerRefOf = (value) => (value === null ? null : typeof value?.id === "string" && typeof value?.name === "string" ? { id: value.id, name: value.name } : undefined);

/** GET /caller's answer (caller/1) as `{kind, key, workspace}`, only the fields the contract names; undefined for any
 *  other body, which checked no key. */
export function callerOf(bytes) {
  let body;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  return callerIn(body);
}

/** callerOf for a body already parsed. */
export function callerIn(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body) || !CALLER_KINDS.has(body.kind)) return undefined;
  const key = callerRefOf(body.key);
  const workspace = callerRefOf(body.workspace);
  return key === undefined || workspace === undefined ? undefined : { kind: body.kind, key, workspace };
}

/** Whether the server says it serves GET /caller (`features.caller: true` in its capabilities, read with no key). A
 *  capabilities read that fails in any way says no: the key check that follows then reports the server as it finds it. */
export async function servesCaller(base) {
  try {
    return (await capabilitiesOf(base))?.features?.caller === true;
  } catch {
    return false;
  }
}

// `agentrun whoami`: the server every command here talks to, and where the key it sends comes from, once that server has
// taken the key. Where the server's capabilities say it serves GET /caller (features.caller), that is the check, and its
// answer, the credential's kind, its key's id and name and the workspace the request acts in (caller/1), is printed as
// `caller`. Else the check is GET /agents?limit=1, the read `agentrun login` checks a token with, and `caller` is null.
// Capabilities answers anyone, with no key or a revoked one, so a 200 there proves nothing about the key; it is read with
// no key. The key is named by its source alone (AGENTRUN_API_KEY, the config `agentrun login` wrote, AGENTRUN_TOKEN, or
// this machine's server token) and the file that holds it, never by any part of it. The address and the key are chosen
// as every command chooses them (cli.mjs targetOf), so this machine's server token goes only to this machine's server.
// A refused key, a server not reached and no key end as every command's do: 4, 3 and 4.
export const WHOAMI = {
  command: ["whoami"],
  pathParams: [],
  summary: "Say which server the CLI talks to, where its key comes from and, where the server says, who that key is, once the server takes it",
  route: "GET /caller where capabilities.features.caller says the server serves it, else GET /agents?limit=1, to check the key",
  help: [],
  options: {},
  async run({ values, env, io, cli }) {
    const target = cli.targetOf(values, env);
    const client = cli.clientOf(target, io);
    const named = { base_url: target.base, key: target.source.key, key_file: target.source.file, accepted: true };
    if (await servesCaller(target.base)) {
      const asked = await cli.request(client, { method: "GET", path: "/caller", headers: {} });
      if (asked.code !== undefined) return asked.code;
      const caller = callerOf(asked.bytes);
      if (caller === undefined) {
        io.stderr.write(`The server at ${target.base} answered GET /v2/caller with ${asked.response.status}, not a caller: its capabilities say it serves the route, but its answer is not one.\n`);
        return 1;
      }
      client.print({ ...named, caller });
      return 0;
    }
    const read = await cli.request(client, { method: "GET", path: "/agents?limit=1", headers: {} });
    if (read.code !== undefined) return read.code;
    // Only the agents list counts: a 200 from another route or another kind of server checked no key.
    if (!isAgentsList(read.bytes)) {
      io.stderr.write(`The server at ${target.base} answered the key check with ${read.response.status}, not an agents list; it is not an AgentRun API, or not at that address.\n`);
      return 1;
    }
    client.print({ ...named, caller: null });
    return 0;
  },
};
