// The secrets serve and each run's process hold: in this module's memory, never in the environment. The launcher
// (launcher/agentrun-serve) hands them to serve over a pipe, and serve hands each run's process those it needs over a
// pipe of its own; each side reads its pipe as this module loads, before anything else, and closes it. A value set on
// process.env would be the default environment of every child, so none is: code that needs one asks `secret(name)`,
// or gets an env object `withSecrets` made for its own use, which no spawn takes. In the server, a secret it was not
// started with may be a tool key saved through the settings API (tool-keys.ts): read by the same name, opened when asked
// for, and handed to a run's process over its pipe like the launcher's, at each launch.
//
// With no launcher (a test that starts the server in its own process), a secret set in the environment is read from it.
import { closeSync, existsSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { keyShaped } from "./secret-cut.js";
import { MIN_SECRET } from "./learn/secrets.js";
import { secretValues } from "./api-token.js";
import { serveFile } from "./serve-file.js";

/** The pipe and how many bytes of it are the secrets: the launcher's, or serve's to a run's process. */
export const SECRETS_FD_ENV = "AGENTRUN_SECRETS_FD";
export const SECRETS_LEN_ENV = "AGENTRUN_SECRETS_LEN";

/** The names of the secrets: the launcher's one list, which its unset, serve's handover and the tests all read. Every
 *  key pi-ai's providers read is on it (model.ts' PROVIDER_KEYS, which the custody test checks against pi-ai's own
 *  table), so a key set for any provider's model is held here, never left in an environment. */
export const SECRET_NAMES: readonly string[] = (() => {
  const launcher = readFileSync(serveFile("launcher/agentrun-serve"), "utf8");
  const list = /^SECRETS='([A-Z0-9_ ]+)'$/m.exec(launcher)?.[1];
  if (!list) throw new Error("agentrun-serve's launcher names no SECRETS");
  return list.split(" ").filter(Boolean);
})();

/** A run's remote MCP servers' credentials, the one entry its pipe holds that is not on the launcher's list: JSON, each
 *  server the run's revision grants a tool of with its URL now and, when that is the run's pinned one, its headers
 *  (mcp-gateway.ts McpCredentials). A run that grants none gets no entry. */
export const MCP_AUTH = "AGENTRUN_MCP_AUTH";

/** The decision keys among them: never among a run's secrets (run-secrets.ts RUN_SECRETS); the runner's claim lays them
 *  on the claim's own environment (claim-secrets.ts) for its decision providers and web tools. */
export const DECISION_KEYS: readonly string[] = ["TYPESAFE_API_KEY", "PARALLEL_API_KEY"];

const held = new Map<string, string>();
/** Whether this process was handed its secrets over a pipe, and closed it. */
let handed: { fd: number; closed: boolean } | undefined;
/** The pair a run's saved sign-in comes as on the same pipe (sign-ins.ts): JSON `{provider, ref, save}`, held apart from
 *  the secrets, so it is no tool's environment and no key a scan looks for by name. */
const SIGN_IN_PAIR = "AGENTRUN_SIGN_IN";
let signIn: string | undefined;

/** NAME=VALUE pairs, each ended by a NUL: what a pipe of secrets carries. A runner writes a run's own process its pairs
 *  with it (run-child-host.ts), as a launcher writes its server's. */
export const encode = (pairs: Iterable<readonly [string, string]>): Buffer => Buffer.concat([...pairs].map(([name, value]) => Buffer.from(`${name}=${value}\0`)));
function decode(bytes: Buffer): void {
  for (const pair of bytes.toString("utf8").split("\0")) {
    const at = pair.indexOf("=");
    if (at > 0 && (SECRET_NAMES.includes(pair.slice(0, at)) || pair.slice(0, at) === MCP_AUTH)) held.set(pair.slice(0, at), pair.slice(at + 1));
    else if (pair.slice(0, at) === SIGN_IN_PAIR) signIn = pair.slice(at + 1);
  }
}

/** Exactly `length` bytes of `fd`, read as the launcher's writer writes them: the end of file before then is a writer
 *  gone short, and refused. */
function readExactly(fd: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  // A run's process gets its pipe from Node's spawn as a socket that does not block: a read before the runner's write
  // lands is EAGAIN, waited out here for as long as a slow start may take, never past it.
  const until = Date.now() + 60_000;
  for (let read = 0; read < length; ) {
    let got: number;
    try {
      got = readSync(fd, bytes, read, length - read, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || Date.now() > until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      continue;
    }
    if (got === 0) throw new Error(`the secrets' pipe ended after ${read} of ${length} bytes`);
    read += got;
  }
  return bytes;
}

{
  const fd = process.env[SECRETS_FD_ENV];
  const length = process.env[SECRETS_LEN_ENV];
  delete process.env[SECRETS_FD_ENV];
  delete process.env[SECRETS_LEN_ENV];
  if (fd !== undefined) {
    handed = { fd: Number(fd), closed: false };
    try {
      decode(readExactly(handed.fd, Number(length ?? 0)));
    } finally {
      // Every child this process starts would otherwise get the pipe: an inherited descriptor has no close-on-exec.
      closeSync(handed.fd);
      handed.closed = true;
    }
  }
  for (const name of SECRET_NAMES) {
    const value = process.env[name];
    if (value === undefined) continue;
    if (!held.has(name)) held.set(name, value);
    delete process.env[name];
  }
}

/** Reads a tool key a person saved through a server's settings API (tool-keys.ts), by name, opened when asked for. Each
 *  server hands its own to what reads for it (its reading, its runs' handover), never through this module, so two
 *  servers in one process never read each other's saved keys. A run's process has none: it gets what it needs over its
 *  pipe, as it gets the rest. */
export type StoredKeys = (name: string) => string | undefined;

/** A name an environment gives a secret: a key, a token, a secret, a pass or a password, after a `_` or alone
 *  (FOO_KEY, GITHUB_TOKEN); an API key or a password with nothing before it too (FOO_APIKEY, PGPASSWORD, DBPASSWD); and a
 *  password written PWD after a `_` (MYSQL_PWD). Never PWD alone or OLDPWD: the shell's working directories. */
export const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASS)$|_PWD$|(?:APIKEY|PASSWORD|PASSWD)$/i;

/** This host's secrets, for a scan of what a run wrote: each one the launcher lists, as this process holds it (never in
 *  the environment once handed over, so a scan of process.env alone sees none of them), and beside it the key a person
 *  saved under that name on the server `stored` reads for (a run that names its tool is handed it), and the value of
 *  every other key, token, secret or password `env` names, and each OTLP header value and endpoint credential
 *  (keptSecrets). One shorter than the checker's MIN_SECRET, whitespace aside, matches too much text by chance to be
 *  refused, and is left out, an OTLP header value's too. */
export const hostSecrets = (env: NodeJS.ProcessEnv, stored?: StoredKeys): string[] => keptSecrets(secretsRead(env, stored), env);

/** Every value hostSecrets reads, before the MIN_SECRET floor: each launcher name's as this process holds it (and the key
 *  `stored` reads under it), each MCP credential, seal key and held token, every key-, token-, secret- or
 *  password-named value of `env`, and the credentials a URL in any of them or in any other variable of `env` writes into
 *  itself (urlSeeds). Empty ones included; the OTLP ones are keptSecrets'. */
function secretsRead(env: NodeJS.ProcessEnv, stored?: StoredKeys): string[] {
  // AGENTRUN_TOKENS's each secret too, not only the list whole (api-token.ts secretValues).
  const held = [...SECRET_NAMES.flatMap((name) => [...secretValues(name, secret(name) ?? ""), stored?.(name) ?? ""]), ...mcpSecretValues(mcpCredentials()), ...sealKeys.keys(), ...heldTokens];
  const named = Object.entries(env).filter(([name]) => SECRET_NAME.test(name) && !SECRET_NAMES.includes(name)).map(([, value]) => value ?? "");
  // The credentials each URL among them, and in every other variable of `env`, writes into itself (urlSeeds).
  const values = [...SECRET_NAMES.map((name) => secret(name, stored) ?? ""), ...Object.values(env).map((value) => value ?? "")];
  const inUrls = urlSeeds(values);
  // The credential-named pairs written into them (pairSeeds: every prefix and piece a pair's value might end at), the
  // exact password a libpq conninfo or a JDBC URL writes, as its driver reads it (writtenPasswords), and a proxy's password written with no scheme (`user:pw@proxy:3128`). The OTLP exporter's header lists are read in
  // their own format, split at their commas first (otlpValues), never as one pair-written value.
  const paired = [...SECRET_NAMES.map((name) => secret(name, stored) ?? ""), ...Object.entries(env).filter(([name]) => !OTLP_HEADER_LISTS.has(name)).map(([, value]) => value ?? "")];
  return [...held, ...named, ...inUrls, ...pairSeeds(paired), ...paired.flatMap(writtenPasswords), ...values.flatMap(schemelessPassword)];
}

/** The variables that hold the OTLP exporter's `key=value,key=value` header lists (otlpHeaderValues reads them). */
const OTLP_HEADER_LISTS = new Set(["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]);

/** A proxy written with no scheme, the whole value (`user:pw@proxy.example:3128`, which curl and others take). */
const SCHEMELESS = /^[^\s:@/]+:([^\s@/]+)@[A-Za-z0-9.-]+(?::\d+)?\/?$/;

/** The password of a proxy written with no scheme (SCHEMELESS), as written and decoded; none for any other value. */
const schemelessPassword = (value: string): string[] => {
  const found = SCHEMELESS.exec(value.trim())?.[1];
  return found === undefined ? [] : [found, decoded(found) ?? found];
};

/** The keywords a libpq conninfo writes a password under. */
const CONNINFO_PASSWORDS = new Set(["password", "sslpassword"]);

/** libpq's whitespace (isspace in the C locale). */
const isSpace = (c: string): boolean => c === " " || (c >= "\t" && c <= "\r");

/** Each password a libpq conninfo writes (`host=db user=app password='a b\'c'`), read as libpq reads one: the whole
 *  value is `keyword = value` pairs apart by whitespace, spaces around the `=` allowed; a value in single quotes runs to
 *  its closing quote, one without them to the first whitespace, and a backslash in either takes the next character as
 *  it is. At any length (the short check counts a short one). None when the value is no conninfo whole: a keyword with
 *  no `=`, a quote never closed, an empty keyword. */
const conninfoPasswords = (value: string): string[] => {
  if (!value.includes("=")) return [];
  const found: string[] = [];
  let at = 0;
  const skip = (): void => {
    while (at < value.length && isSpace(value[at])) at++;
  };
  for (skip(); at < value.length; skip()) {
    const start = at;
    while (at < value.length && value[at] !== "=" && !isSpace(value[at])) at++;
    const keyword = value.slice(start, at);
    skip();
    if (keyword === "" || value[at] !== "=") return [];
    at++;
    skip();
    const quoted = value[at] === "'";
    if (quoted) at++;
    let word = "";
    for (;;) {
      if (at >= value.length) {
        if (quoted) return [];
        break;
      }
      const c = value[at++];
      if (c === "\\") {
        if (at < value.length) word += value[at++];
      } else if (quoted ? c === "'" : isSpace(c)) break;
      else word += c;
    }
    if (CONNINFO_PASSWORDS.has(keyword)) found.push(word);
  }
  return found;
};

/** Each password a JDBC URL writes among the properties after its first `;`
 *  (`jdbc:sqlserver://db:1433;user=app;password=<pw>;encrypt=true`), read as the drivers that take them read one: a
 *  property runs to the next `;`, a value in braces to its closing brace (a doubled `}}` inside is one `}`), and its
 *  name is `password` in any case, spaces around it aside. At any length, as written and without spaces at its ends.
 *  None for a value that is not a JDBC URL. */
const jdbcPasswords = (value: string): string[] => {
  const text = value.trim();
  if (!/^jdbc:/i.test(text)) return [];
  const found: string[] = [];
  for (let at = text.indexOf(";"); at >= 0 && at < text.length; ) {
    at++;
    const equals = text.indexOf("=", at);
    const semicolon = text.indexOf(";", at);
    if (equals < 0) break;
    if (semicolon >= 0 && semicolon < equals) {
      at = semicolon;
      continue;
    }
    const name = text.slice(at, equals).trim().toLowerCase();
    let word = "";
    let next: number;
    if (text.slice(equals + 1).trimStart().startsWith("{")) {
      let cursor = text.indexOf("{", equals + 1) + 1;
      for (;;) {
        if (cursor >= text.length) break;
        if (text[cursor] === "}") {
          if (text[cursor + 1] === "}") {
            word += "}";
            cursor += 2;
            continue;
          }
          cursor++;
          break;
        }
        word += text[cursor++];
      }
      const after = text.indexOf(";", cursor);
      next = after < 0 ? text.length : after;
    } else {
      next = semicolon < 0 ? text.length : semicolon;
      word = text.slice(equals + 1, next);
    }
    if (name === "password") found.push(...new Set([word, word.trim()]));
    at = next;
  }
  return found;
};

/** The exact password a connection string written into `value` carries, each as its driver reads it: a libpq
 *  conninfo's (conninfoPasswords) and a JDBC URL's `;password=` (jdbcPasswords). At any length: the held lists floor
 *  them, and the short check counts a short one (shortSecretNames). */
const writtenPasswords = (value: string): string[] => [...conninfoPasswords(value), ...jdbcPasswords(value)];

/** The value of each credential-named `name=value` pair written into `values` (credentialPrefixes: after a space, a `;`,
 *  a `&` or the start, as a libpq conninfo or a cookie writes it; pieceValues: one after a `;`, `?`, `#` or `/` too, as a
 *  JDBC URL writes it), each MIN_SECRET long or more, whitespace aside. A URL's user is never read here (urlSeeds reads
 *  a URL's userinfo for its keys alone). */
const pairSeeds = (values: readonly string[]): string[] =>
  values
    .filter((value) => value.includes("="))
    .flatMap((value) => [...credentialPrefixes(value), ...pieceValues(value)])
    .filter((value) => value.replace(/\s+/g, "").length >= MIN_SECRET);

/** Every secret value hostSecrets reads of `env` with `extra`, and each OTLP header value and endpoint credential, at any
 *  length (whitespace alone is none): what the runner's redactor is offered (runner/redact.ts offeredSecrets), the ones
 *  shorter than MIN_SECRET among them, which it leaves out, so it can tell a runner that holds secrets it cuts none of
 *  (runner/redact.ts mustSeed). */
export const offeredHostSecrets = (env: NodeJS.ProcessEnv, extra: readonly string[] = []): string[] =>
  [...new Set([...secretsRead(env), ...extra, ...otlpValues(env, true)])].filter((value) => value.trim() !== "");

/** Whether `value` is a secret the redactor cuts from nothing: shorter than MIN_SECRET, whitespace aside, and not empty. */
const tooShort = (value: string): boolean => {
  const bare = value.replace(/\s+/g, "");
  return bare !== "" && bare.length < MIN_SECRET;
};

/** The variables whose secret this process holds is shorter than MIN_SECRET, whitespace aside (an empty one is none): a
 *  secret the redactor cuts from nothing, as it would match too much text by chance. Each launcher name (SECRET_NAMES) as
 *  this process holds it, every other variable of `env` named like a secret (SECRET_NAME), and every variable of `env`
 *  or launcher name that writes a short credential into itself in a form the redactor reads one in (secretsRead): a
 *  URL's password or credential parameter (urlCredentials; a user with no password beside it is a name, not a key; a
 *  password with a raw `#` or `?` in it, read as libpq reads it), its slashes JSON-escaped too, a scheme-less proxy's
 *  password, or a libpq conninfo's or a JDBC URL's password (writtenPasswords). Names alone, never a value. A server that more than one caller reaches
 *  does not start with one (server.ts startServe), nor does a runner apart from its server that counts it as serving
 *  others (runner/main.ts runnerServesOthers). */
export const shortSecretNames = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const urlShort = (value: string): boolean =>
    URL_START.test(value) && urlSpans(value).some(({ start, end }) => urlCredentials(value, start, end, { spans: new Set(), left: QUERY_BUDGET }, "keys", false).some(tooShort));
  // A credential written into a value as one reading gives it whole: a URL's (its slashes JSON-escaped too, as urlSeeds
  // reads it), a scheme-less proxy's password (schemelessPassword), and a libpq conninfo's or a JDBC URL's password as
  // its driver reads it (writtenPasswords). Any other credential-named pair's readings (pairSeeds) are every prefix and
  // piece its value might end at, so the redactor finds the key whatever ends it; none of them is known to be the key,
  // so a short one among them says nothing of the key's length, and they are not counted here. The OTLP header lists
  // are read in their own format (otlpValues), never as a connection string.
  const writesShort = (value: string, name = ""): boolean =>
    urlShort(value) ||
    (value.includes("\\/") && urlShort(value.replace(/\\\//g, "/"))) ||
    schemelessPassword(value).some(tooShort) ||
    (!OTLP_HEADER_LISTS.has(name) && writtenPasswords(value).some(tooShort));
  const launcher = SECRET_NAMES.filter((name) => tooShort(own(name) ?? "") || writesShort(own(name) ?? ""));
  const others = Object.entries(env)
    .filter(([name, value]) => !SECRET_NAMES.includes(name) && ((SECRET_NAME.test(name) && tooShort(value ?? "")) || writesShort(value ?? "", name)))
    .map(([name]) => name);
  return [...new Set([...launcher, ...others])];
};

/** Why a server that more than one caller reaches (`reaches`: server.ts whyNotOwnersServer's reasons), or a runner that
 *  counts its server as serving others (runner/main.ts runnerServesOthers), does not start while it holds a secret
 *  shorter than 8 characters (`short`: shortSecretNames), in words naming each variable and never its value; undefined
 *  when it starts. Its redactor cuts no value that short (it would match too much text by chance), so such a secret would
 *  go uncut from its runs' model requests, files and records. One owner's own server on their own machine, and the
 *  runner beside it, start as before; that runner refuses a claim only when its redactor was handed a secret 8
 *  characters or more and does not hold it (runner/redact.ts mustSeed). `who`: "this server", or "this runner". */
export function shortSecretRefusal(short: readonly string[], reaches: readonly string[], who = "this server"): string | undefined {
  if (short.length === 0 || reaches.length === 0) return undefined;
  const one = short.length === 1;
  return `${short.join(", ")} ${one ? "is" : "are"} shorter than 8 characters, and ${who} ${reaches.join("; ")}: its redactor cuts no secret that short from what its runs send and write. Give ${one ? "it" : "each"} in full, or unset ${one ? "it" : "them"}.`;
}

/** `url` as a refusal may say it: without a user or password written into it. A value no parser reads is said as set. */
export function addressSaid(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "") return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return "set, but not a URL";
  }
}

/** The seal keys this process's open stores were booted with (seal-key.ts bootSealKey), by how many hold each: several
 *  data directories in one process each keep their own. Never read as a secret by name (each holder passes its own key
 *  on): only listed by hostSecrets, so what a run writes is cut of every one. */
const sealKeys = new Map<string, number>();

/** Lists `text` among this process's seal keys, for redaction alone, until the returned release is called. */
export function holdSealKey(text: string): () => void {
  sealKeys.set(text, (sealKeys.get(text) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (sealKeys.get(text) ?? 1) - 1;
    if (left > 0) sealKeys.set(text, left);
    else sealKeys.delete(text);
  };
}

/** Tokens this process read that no environment names (a ChatGPT sign-in's access and refresh tokens), newest last, for
 *  redaction alone: kept after they rotate, since text written before a renewal can still hold the old one. */
const heldTokens = new Set<string>();
const HELD_TOKENS = 64;

/** Lists each of `texts` among this process's secrets, for redaction alone. */
export function holdSecret(...texts: string[]): void {
  for (const text of texts) {
    if (!text) continue;
    heldTokens.delete(text);
    heldTokens.add(text);
  }
  for (const oldest of heldTokens) {
    if (heldTokens.size <= HELD_TOKENS) break;
    heldTokens.delete(oldest);
  }
}

/** A secret this process was started with: as handed over, else (no launcher) as its environment has it now. */
const own = (name: string): string | undefined => held.get(name) ?? process.env[name];

/** A secret this process was handed (over its pipe, or in its environment), never one it made itself: what a start asks
 *  to tell a handed seal key from none, so a second server in one process makes or reads its own and is not handed the
 *  first one's. */
export const handedSecret = (name: string): string | undefined => held.get(name) ?? process.env[name];

/** A secret's value: this process's own, which wins (tool-keys.ts' `source: "server"` is exactly these), else a key
 *  saved on the server `stored` reads for, opened now. One that does not open is absent, never a crash. */
export const secret = (name: string, stored?: StoredKeys): string | undefined => {
  const value = own(name);
  return value || (stored?.(name) ?? value);
};

/** The names whose values a withSecrets env took from the keys saved on the server (StoredKeys), not its own. */
const SAVED = Symbol("agentrun.saved-keys");

/** `env` with the secrets this process holds, for this process's own reading: every one, or (`"own"`) only those it was
 *  started with, none saved. Each secret is a property that does not enumerate: `env.NAME` reads it, while a spread of
 *  the object, or a spawn given it (Node builds a child's environment from its enumerable keys), leaves it out. Which
 *  came from a saved key is said too (savedIn), never a value. */
export const withSecrets = (env: NodeJS.ProcessEnv, which: "all" | "own" = "all", stored?: StoredKeys): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = { ...env };
  const saved = new Set<string>();
  for (const name of SECRET_NAMES) {
    const value = which === "own" ? own(name) : secret(name, stored);
    if (value !== undefined) Object.defineProperty(out, name, { value, enumerable: false, writable: false, configurable: false });
    if (value !== undefined && which === "all" && !own(name)) saved.add(name);
  }
  Object.defineProperty(out, SAVED, { value: saved, enumerable: false });
  return out;
};

/** A copy of `env` (one withSecrets made) with every own property as it is: each secret still read by name and never
 *  enumerated, savedIn still saying which were saved, and its symbols. A spread keeps none of the secrets, so a copy
 *  that is read for a key is made with this (env-copy.test.mjs scans for spreads). */
export const copyEnv = <T extends object>(env: T): T => Object.create(Object.getPrototypeOf(env), Object.getOwnPropertyDescriptors(env)) as T;

/** The secrets of `env` (one withSecrets made) that were saved on the server, not its own, by name. */
export const savedIn = (env: NodeJS.ProcessEnv): ReadonlySet<string> => (env as { [SAVED]?: Set<string> })[SAVED] ?? new Set();

/** The environment a child gets: `env` with every secret name taken out, and every other name shaped like a key
 *  (secret-cut.ts' keyShaped) with them, a backstop for a key no list names. Nothing passes the rule by name: a run's own
 *  descriptors (its secrets' pipe, its decision keys') are set on the environment after this cut. The server holds only
 *  the names on the launcher's list, so such a key stays in its own environment, never in a run's or another child's.
 *  Every environment serve builds for a child from its own takes this cut. */
export const withoutSecrets = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAMES.includes(name) && !keyShaped(name)));

/** What a run's process is handed: the secrets named `names` that this process holds, or its server saved (`stored`),
 *  as its pipe carries them. */
export function handover(names: readonly string[], stored?: StoredKeys): Buffer {
  return encode(names.flatMap((name) => {
    const value = secret(name, stored);
    return value === undefined ? [] : [[name, value] as const];
  }));
}

/** A `key=value,key=value` list (OTEL_EXPORTER_OTLP_HEADERS, OTEL_RESOURCE_ATTRIBUTES), each part percent-decoded; a
 *  part that is not one is skipped. */
export function keyValues(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (text ?? "").split(",")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    try {
      const key = decodeURIComponent(part.slice(0, at).trim());
      if (key) out[key] = decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      continue;
    }
  }
  return out;
}

/** The MCP credentials this process was handed (MCP_AUTH), by server; none when it was handed none. */
export function mcpCredentials(): Record<string, { url: string; headers?: Record<string, string>; unopened?: string }> {
  try {
    const parsed: unknown = JSON.parse(held.get(MCP_AUTH) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as never) : {};
  } catch {
    return {};
  }
}

/** The OTLP header names whose value is not held (otlpHeaderValues), matched in any case: the standard headers that say
 *  how a body is sent, which carry no key. Every other header's value is held, an unknown name's too: a name not on this
 *  list never means its value is safe. */
export const OTLP_PLAIN_HEADERS: readonly string[] = ["content-type", "accept", "content-encoding", "user-agent"];

/** `text` percent-decoded, or undefined when it can't be. */
const decoded = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/** The OTLP header names whose value is on no held list but is cut from the tracer's own lines (otlpHeaderCut), matched
 *  in any case: a backend's dataset or tenant, which says where spans go and carries no key. Such a value is often a
 *  word like `production`, which a held list would find in nearly every project a source capture reads and in served
 *  text. Only the names here: an unknown name's value is still held. */
export const OTLP_CUT_ONLY_HEADERS: readonly string[] = ["x-honeycomb-dataset", "x-axiom-dataset", "x-scope-orgid"];

/** An auth scheme before its credential, as a header writes it (`Bearer <token>`, `Basic <base64>`, `Api-Key <key>`,
 *  `sentry sentry_key=<key>`): a token, then a space or its `%20`. */
const AUTH_SCHEME = /^[A-Za-z][\w.+-]*(?:\s+|%20)/;

/** The auth schemes a backend's header writes before its credential, in any case, under any header name. */
const KNOWN_SCHEME = /^(?:bearer|basic|api-?key|api-?token|token|sentry|splunk|geniekey)(?:\s+|%20)/i;

/** Whether a header's or an endpoint's query parameter's name says its value is a credential (`authorization`,
 *  `x-sentry-auth`, `x-api-key`, `access_token`, `apiKey2`, `X-Amz-Signature`, `sessionid`): a name is split at each
 *  non-alphanumeric and at each lower-to-upper case change, a word's trailing digits are dropped (`key2` is `key`), and
 *  a word counts when it is one of CREDENTIAL_WORDS, ends in one of CREDENTIAL_ENDINGS (`accesstoken`, `dbpasswd`,
 *  `writekey`, `hmackey`), or starts with one of CREDENTIAL_STARTS and is more than its plural (`tokenvalue`,
 *  `passwordhash`; never `tokens`). `auth`, `key`, `sig` and `session` start no compound, so a word that only starts like
 *  one says nothing (`authority`, `keyspace`, `sessions`). */
const CREDENTIAL_WORDS = new Set(["authorization", "auth", "key", "apikey", "token", "secret", "password", "passwd", "pwd", "pass", "pw", "passphrase", "sig", "signature", "credential", "credentials", "jwt", "session"]);
const CREDENTIAL_ENDINGS = ["key", "token", "secret", "password", "passwd", "pwd", "passphrase", "auth", "authorization", "sig", "signature", "credential", "credentials", "jwt", "sessionid"];
const CREDENTIAL_STARTS = ["token", "secret", "password", "passwd", "jwt"];
const credentialWord = (word: string): boolean => {
  const bare = word.replace(/\d+$/, "");
  return CREDENTIAL_WORDS.has(bare)
    || CREDENTIAL_ENDINGS.some((ending) => bare.endsWith(ending))
    || CREDENTIAL_STARTS.some((start) => bare.startsWith(start) && bare.length > start.length + 1);
};
const credentialNamed = (name: string): boolean =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).some(credentialWord);

/** Where a URL starts: a scheme, then `://`; or `//` alone (a scheme-relative URL, `//<key>@host`) at the start of the
 *  text or after a space, a quote, `=`, `(`, `,`, `;` or `&`, never inside a path (`/a//b`). A scheme is read at most 32
 *  characters long, so a long word with no `://` after it costs one short look from each of its letters. */
const URL_START = /[A-Za-z][\w+.-]{0,31}:\/\/|(?<=^|[\s"'=(,;&])\/\//;
const URL_HEAD = /(?:[A-Za-z][\w+.-]{0,31}:)?\/\//y;

/** How many readings of one URL's userinfo urlParts takes at most, and how many characters its shorter readings (all
 *  but the RFC's and the first `@`'s) take together at most: a value can hold thousands of `@`, and a reading at each
 *  would hold, and the [otel] cut compile into one pattern, their count times the value's length. */
const MAX_READINGS = 16;
const READINGS_BUDGET = 4096;

/** How many characters of URL queries one header value's read (innerCredentials) takes after the first query it reads:
 *  a value of URLs nested each in the last's query gives each a query running to the value's end, and reading every one
 *  would hold their count times the value's length. The pair reads (credentialPrefixes, pieceValues) still cover every
 *  query's text. */
const QUERY_BUDGET = 4096;

/** The URL queries one header value's read has taken (`spans`, each its `from to`) and the QUERY_BUDGET characters left. */
type QueriesRead = { spans: Set<string>; left: number };

/** A URL as RFC 3986 reads it, `text` from `start` (its scheme, or the `//` of a scheme-relative one) to `end`: its
 *  authority, up to the first `/`, `?` or `#`; the readings of its userinfo, the RFC's first (everything before the
 *  authority's last `@`, so a password's `;`, `&`, `=`, `,`, `'` or raw `@` stays in it), then, when the authority holds
 *  more than one `@`, the one up to its first `@` and the next shorter ones, up to MAX_READINGS in all and
 *  READINGS_BUDGET characters for those after the first two (a URL with no closing mark, followed by a pair holding an
 *  `@`, `...@relay.invalid&contact=ops@team`, reads too long a userinfo, and a redactor holding an extra candidate is
 *  safe where missing one leaks); and where its query is, from the first `?` to a `#`. Read in place, never copied to
 *  `end`: a value of thousands of URLs one inside the next costs each only its authority. Undefined when no URL starts
 *  at `start`. */
const urlParts = (text: string, start: number, end: number): { readings: string[]; wide: string | undefined; query: readonly [number, number]; fragment: readonly [number, number] } | undefined => {
  URL_HEAD.lastIndex = start;
  if (!URL_HEAD.test(text)) return undefined;
  const from = URL_HEAD.lastIndex;
  let stop = from;
  while (stop < end && !"/?#".includes(text[stop])) stop++;
  const authority = text.slice(from, stop);
  const ats = [...authority.matchAll(/@/g)].map((at) => at.index);
  const kept = ats.length > 1 ? [ats[ats.length - 1], ats[0]] : ats;
  let budget = READINGS_BUDGET;
  for (let next = 1; next < ats.length - 1 && kept.length < MAX_READINGS && ats[next] <= budget; next++) {
    budget -= ats[next];
    kept.push(ats[next]);
  }
  // libpq's reading: the userinfo runs to the last `@` before the first `/`, past a `?` or `#` (a password with a raw `#`
  // or `?` in it, which libpq and others take). Taken beside the RFC's only when it reaches past it.
  let slash = stop;
  while (slash < end && text[slash] !== "/") slash++;
  const wideAt = text.slice(from, slash).lastIndexOf("@");
  const wide = wideAt >= authority.length ? text.slice(from, from + wideAt) : undefined;
  const readings = kept.map((at) => authority.slice(0, at));
  const mark = text.indexOf("?", stop);
  const hash = text.indexOf("#", stop);
  const query = mark >= 0 && mark < end && (hash < 0 || hash > mark) ? [mark + 1, hash >= 0 && hash < end ? hash : end] as const : [0, 0] as const;
  // A fragment's pairs, read as a query's: an OAuth implicit grant's callback carries `#access_token=` there.
  const fragment = hash >= 0 && hash < end ? [hash + 1, end] as const : [0, 0] as const;
  return { readings, wide, query, fragment };
};

/** How long a URL's user must be to be held when no password stands beside it (a DSN's `https://<key>@host/1`): a key's
 *  length, past an ordinary account's name (`postgres://postgres@localhost`), which cutting would cut a word. Its query's
 *  credentials are held at any length past MIN_SECRET, the same value as its user or not (urlCredentials `keys`). */
const KEY_AS_USER = 16;

/** A user or password as a URL parser writes it back (a client's error may quote the URL it parsed): `;`, `=`, `@`, `:`
 *  and the like percent-encoded. */
const asParsed = (part: string): string => {
  const url = new URL("http://host.invalid");
  url.password = part;
  return url.password;
};

/** The credentials a URL writes into itself (`text` from `start` to `end`, urlParts): the user and password of its
 *  userinfo (before its first `:` and after it), each as written, decoded and as a parser writes it back, the RFC's
 *  reading at any length and each shorter reading's only at MIN_SECRET or more (so a short piece of a password, `pa` of
 *  `pa@ss...`, cuts no ordinary word), and the value of each query parameter whose name says it is one
 *  (credentialNamed), the query split at `&` alone and again at `&` and `;`, as written and decoded; none when no URL
 *  starts at `start`. A query already in `queriesRead` (several URLs nested in one share it) is not read again, and
 *  after the first one read, one is read only while QUERY_BUDGET has room for all of it. `users`: `keys` reads the
 *  userinfo for its keys alone (urlSeeds): a user beside a password is an account's name and is left out (its password
 *  is read whatever it is, the user's own name included), and a user with no password beside it is read only in its
 *  forms KEY_AS_USER long or more. Its query is read the same either way. */
const urlCredentials = (text: string, start = 0, end = text.length, queriesRead: QueriesRead = { spans: new Set(), left: QUERY_BUDGET }, users: "all" | "keys" = "all", wideFloor = true): string[] => {
  const url = urlParts(text, start, end);
  if (!url) return [];
  const forms = (part: string) => [part, decoded(part) ?? part, asParsed(part)];
  const userinfo = url.readings.flatMap((reading, at) => {
    const colon = reading.indexOf(":");
    const parts = colon < 0
      ? forms(reading).filter((form) => users === "all" || form.length >= KEY_AS_USER)
      : [...(users === "all" ? forms(reading.slice(0, colon)) : []), ...forms(reading.slice(colon + 1))];
    return at === 0 ? parts : parts.filter((part) => part.replace(/\s+/g, "").length >= MIN_SECRET);
  });
  // libpq's wider reading (urlParts `wide`): its password alone, at MIN_SECRET or more, since a `?` or `#` before an `@`
  // may as well be a query's or fragment's. `wideFloor` false (shortSecretNames): at any length, since where the RFC's
  // reading finds no `@` it is the only reading of the password there is.
  // Its user and password split at a `:` before any `?` or `#`: one after them is the query's or fragment's own text (a
  // `mailto:ops@host` contact), never a password.
  const colon = url.wide?.indexOf(":") ?? -1;
  const mark = url.wide?.search(/[?#]/) ?? -1;
  if (url.wide !== undefined && colon >= 0 && (mark < 0 || colon < mark)) userinfo.push(...forms(url.wide.slice(colon + 1)).filter((part) => !wideFloor || part.replace(/\s+/g, "").length >= MIN_SECRET));
  return [...userinfo, ...[url.query, url.fragment].flatMap(([from, to]) => pairsRead(text, from, to, queriesRead))];
};

/** The value of each credential-named pair (credentialNamed) of a URL's query or fragment, `text` from `from` to `to`,
 *  as written and decoded; none when the span is empty, already in `queriesRead`, or, after the first one read, past
 *  what QUERY_BUDGET has left. */
const pairsRead = (text: string, from: number, to: number, queriesRead: QueriesRead): string[] => {
  const span = `${from} ${to}`;
  if (from === to || queriesRead.spans.has(span)) return [];
  if (queriesRead.spans.size > 0) {
    if (to - from > queriesRead.left) return [];
    queriesRead.left -= to - from;
  }
  queriesRead.spans.add(span);
  // Read split at `&` alone (a WHATWG parser's reading, a value's raw `;` kept), and each `&` piece holding a `;` split
  // at it too (a path parameter's or a cookie's reading): both, so a key with a `;` in it is held whole and a pair after
  // a `;` alone. A query writes a space as `+`; a user and password do not.
  const pieces = text.slice(from, to).split("&");
  return [...pieces, ...pieces.filter((piece) => piece.includes(";")).flatMap((piece) => piece.split(";"))].flatMap((pair) => {
    const at = pair.indexOf("=");
    const name = pair.slice(0, Math.max(at, 0)).replace(/\+/g, " ");
    const value = pair.slice(at + 1);
    return at > 0 && credentialNamed(decoded(name) ?? name) ? [value, decoded(value.replace(/\+/g, " ")) ?? value] : [];
  });
};

/** Each URL inside a header value (a DSN, a relay's address) as the spans of text it takes, one starting at every
 *  `scheme://` (URL_START), so a URL inside another's query or path is read too: from its scheme to the quote that
 *  closes it when a `'` or `"` opens it (comes right before its scheme and is closed later), else to the first space or
 *  quote, and, when that is a quote, also on to the first space (RFC 3986 allows a raw `'` in a userinfo, so both
 *  readings are taken). Read inside a span alone (urlParts), a quoted URL's userinfo never runs past its closing quote to
 *  a later `@`, and an unquoted one's runs past any `;`, `&`, `=` or `,`. */
const urlSpans = (value: string): { start: number; end: number }[] => {
  const spans: { start: number; end: number }[] = [];
  const start = new RegExp(URL_START.source, "g");
  // The first match of `mark` at or after an index, found once for every index from the last one asked up to it: URLs
  // nested one in the next share their end, and a search from each would read the rest of the value again.
  const nextOf = (mark: RegExp): ((from: number) => number) => {
    let asked = -1;
    let found = -1;
    return (from) => {
      if (from < asked || from > found) {
        mark.lastIndex = from;
        found = mark.exec(value)?.index ?? value.length;
      }
      asked = from;
      return found;
    };
  };
  const nextStop = nextOf(/[\s'"]|$/g);
  const nextSpace = nextOf(/\s|$/g);
  for (let found = start.exec(value); found; found = start.exec(value)) {
    const open = value[found.index - 1];
    const from = found.index + found[0].length;
    const closing = open === "'" || open === '"' ? value.indexOf(open, from) : -1;
    if (closing >= 0) {
      spans.push({ start: found.index, end: closing });
      continue;
    }
    const end = nextStop(from);
    spans.push({ start: found.index, end });
    if (value[end] === "'" || value[end] === '"') spans.push({ start: found.index, end: nextSpace(end) });
  }
  return spans;
};

/** A separator in a header value: `&`, `;`, a comma or a space, raw or percent-encoded (`%26`, `%3B`, `%2C`, `%20`, in
 *  any case). One splits the value's `name=value` pairs, or sits inside a key: a reader can't tell which, so a
 *  credential's value is held up to each one (credentialPrefixes). */
const SEPARATOR = /[&;,\s]|%26|%3B|%2C|%20/gi;

/** A pair's value in quotes, raw or written `%22` or `%27` (QUOTED), a quote opening one (OPEN_QUOTE), and a quote
 *  closing one (CLOSE_QUOTE). */
const QUOTED = /^(["']|%22|%27)(.*)\1$/;
const OPEN_QUOTE = /^(?:["']|%22|%27)/;
const CLOSE_QUOTE = /(?:["']|%22|%27)$/;

/** Whether `text` reaches the held lists' floor: MIN_SECRET characters or more, decoded and whitespace aside. */
const atFloor = (text: string): boolean => (decoded(text) ?? text).replace(/\s+/g, "").length >= MIN_SECRET;

/** Whether `text`, decoded, is itself a `name=value` pair named like no credential (`theme=dark-mode`): a word, `=`,
 *  then a value that starts with no other `=` (a base64 credential's padding, `<b64>=`, makes no pair). */
const PAIR_SHAPE = /^([A-Za-z][\w.-]*)=[^=]/;
const plainPair = (text: string): boolean => {
  const pair = PAIR_SHAPE.exec(decoded(text) ?? text);
  return pair !== null && !credentialNamed(pair[1]);
};

/** What a credential's value whose part before its first `;` is empty (`;<key>`) holds after that `;`: the rest whole,
 *  as a reader that skips an empty part reads it, and its first piece up to a `;` at the floor or longer (atFloor), so
 *  `;a;<key>` gives `<key>`, never an `a` the tracer's cut would take from every word; neither when it is a pair named
 *  like no credential (plainPair, `;theme=dark-mode`). Nothing for any other value. */
const afterEmpty = (value: string): string[] => {
  if (!value.startsWith(";")) return [];
  const after = value.replace(/^;+/, "");
  const piece = after.split(";").find(atFloor);
  return [after, ...(piece === undefined ? [] : [piece])].filter((taken) => !plainPair(taken));
};

/** What one prefix of a credential's value holds: the prefix; out of a matching pair of quotes around it, raw or written
 *  `%22` or `%27`, at any length; without a lone opening or a lone closing quote, at the floor or longer (atFloor: a
 *  shorter rest, `token=%27a`, would cut ordinary words from the tracer's lines); each of those after an empty first
 *  part (afterEmpty), when `afterRead`; and each as written and decoded. Not one whose decoded form is only `=`, `;`,
 *  `&`, quotes, commas and spaces (a base64 credential's padding read as a pair, `token=;` before a space, a lone `'` or
 *  its `%27`, `api_key=%2C`, `api_key=&` read to its end), as written or decoded: otlpHeaderCut has no length floor, and
 *  it would cut those characters everywhere in the tracer's lines. */
const heldForms = (value: string, afterRead: boolean): string[] => {
  const quoted = QUOTED.exec(value);
  const lone = [value.replace(OPEN_QUOTE, ""), value.replace(CLOSE_QUOTE, "")].filter((form) => form !== value && atFloor(form));
  const forms = [value, ...(quoted ? [quoted[2]] : []), ...lone];
  const after = (form: string): string[] => (afterRead ? afterEmpty(form) : []);
  return forms
    .flatMap((form) => [form, ...after(form)])
    .flatMap((form) => [form, decoded(form) ?? form])
    .concat(forms.flatMap((form) => after(decoded(form) ?? form)))
    .filter((form) => /[^=;&"',\s]/.test(decoded(form) ?? form));
};

/** How many characters credentialPrefixes takes in all from one text for the prefixes it budgets: each pair's value
 *  runs to the text's end, so a text of thousands of pairs, each read up to each separator after it, would hold their
 *  count times the text's length. */
const PREFIX_BUDGET = 4096;

/** A raw `&` or space at either end of a prefix as written: a value that opens with one (`sentry_key= @`), or a prefix
 *  that ends inside a run of separators (`token=+  ;`, `api_key=@&` read to its end). No key is read that way by any
 *  reader that splits pairs, so beyond a pair's first prefix such a prefix is held only at the floor or longer
 *  (atFloor): shorter, it would cut a character or two, with that `&` or space, from every tracer line. */
const RAW_EDGE = /^[&\s]|[&\s]$/;

/** A `;` that opens a value and the separator a prefix of it ends at, written the same way (a raw `;` both, or `%3B`
 *  both): the reader that skips the empty part before that `;` (afterEmpty) reads the piece up to the next one itself. */
const sameSemicolon = (prefix: string, separator: string): boolean => {
  const opening = prefix.startsWith(";") ? ";" : prefix.slice(0, 3).toLowerCase() === "%3b" ? "%3b" : "";
  return opening !== "" && separator.toLowerCase() === opening;
};

/** A separator's kind: its text, an encoded one in any case the same (`%3b` is `%3B`), and any whitespace one kind. */
const separatorKind = (separator: string): string => (/^\s$/.test(separator) ? " " : separator.toLowerCase());

/** The value of each `name=value` pair of `text` whose name says it is a credential (credentialNamed), held at every
 *  boundary: a pair is a run of `text` between separators (SEPARATOR) whose first `=` has a name before it, the name
 *  being what follows the last `/`, `?`, `#` or `:` before that `=` (a URL's query, `https://relay/v1?region=us`, names
 *  `region`); its value runs from the `=` to the end of `text`, and each prefix of it that ends just before a separator
 *  is held, the whole rest one more, each by heldForms. A key may hold any separator, raw or encoded, and the pairs
 *  around it may be joined by any other, so no one split finds it: one of these prefixes is the key alone, whatever
 *  ends it. A pair's first prefix (up to its first separator) is always taken, and so is the last credential pair's
 *  whole rest; the others are taken pair by pair, shortest first within a pair, while PREFIX_BUDGET has room for all of
 *  one. Past the budget, a pair still holds its value as a reader that splits pairs at some kinds of separator
 *  (separatorKind) reads it, up to the first separator of one of those kinds: its prefix up to the next separator of
 *  each kind, until it has passed one of each kind that opens it. The kinds that open a pair are those of every
 *  separator since the last `=` before its name (with the text's start while there is none): a reader that splits at
 *  any of them finds the pair (`; session=`, `&foo;api_key=`), and one that splits at none of them never does. Each
 *  pair's walk ends at the first separator of the last of its opening kinds to come, or at the text's end when one
 *  never comes, and then the pair holds its whole rest too: a reader of the kind that never comes reads the value to
 *  the end (`&token=<a>;<b>;secret=<c>` with no `&` after it). A later pair that the last kind seen opens has one of
 *  that kind after this pair's `=`, so its name comes after this walk's end. So the walks that end at one kind are
 *  disjoint, all walks take at most nine passes over the separators (eight kinds and the text's start), and these
 *  prefixes hold at most eight times that, 72 times `text`'s length, in all. A later pair that a kind which never comes
 *  opens would need one of it after this pair's `=`, so at most one pair per kind, and the text's start, holds its
 *  whole rest this way: at most nine times `text`'s length more. One past the first with a raw `&` or space at an end
 *  is held only at the floor or longer (RAW_EDGE). A prefix that ends at a `;` written as the one that opens it is not
 *  read after that `;` (sameSemicolon). */
const credentialPrefixes = (text: string): string[] => {
  const separators = [...text.matchAll(SEPARATOR)].map((found) => ({ start: found.index, end: found.index + found[0].length, kind: separatorKind(found[0]), text: found[0] }));
  const startOf = (at: number): number => (at < separators.length ? separators[at].start : text.length);
  const pairs: { value: number; first: number; opening: Set<string> }[] = [];
  // The kinds of the separators since the last `=`, and "" (the text's start) while no `=` has come.
  let opening = new Set([""]);
  let equals = -1;
  for (let at = 0; at <= separators.length; at++) {
    const from = at === 0 ? 0 : separators[at - 1].end;
    if (at > 0) opening.add(separators[at - 1].kind);
    if (equals < from) equals = text.indexOf("=", from);
    if (equals < 0) break;
    if (equals >= startOf(at)) continue;
    const name = text.slice(from, equals).split(/[/?#:]/).at(-1) ?? "";
    if (equals > from && credentialNamed(decoded(name) ?? name)) pairs.push({ value: equals + 1, first: at, opening });
    opening = new Set();
  }
  let left = PREFIX_BUDGET;
  return pairs.flatMap(({ value, first, opening }, index) => {
    const ends = new Set([first]);
    for (let at = first + 1; at < separators.length && separators[at].start - value <= left; at++) {
      left -= separators[at].start - value;
      ends.add(at);
    }
    if (first < separators.length) {
      if (index === pairs.length - 1) ends.add(separators.length);
      else if (text.length - value <= left) {
        left -= text.length - value;
        ends.add(separators.length);
      }
    }
    const kinds = new Set<string>();
    let unseen = opening.size;
    for (let next = first; next < separators.length && unseen > 0; next++) {
      const { kind } = separators[next];
      if (kinds.has(kind)) continue;
      kinds.add(kind);
      ends.add(next);
      if (opening.has(kind)) unseen--;
    }
    // An opening kind that never comes: its reader reads the value to the text's end.
    if (unseen > 0) ends.add(separators.length);
    return [...ends].flatMap((at) => {
      const prefix = text.slice(value, startOf(at));
      if (at !== first && RAW_EDGE.test(prefix) && !atFloor(prefix)) return [];
      return heldForms(prefix, at === separators.length || !sameSemicolon(prefix, separators[at].text));
    });
  });
};

/** The breaks of the piece read (pieceValues): `;`, `&`, a comma (or its `%2C`), spaces, and `?`, `#` and `/`. */
const PIECE_BREAK = /[;&,\s?#/]+|%2C/i;

/** The value of each credential-named pair that starts inside a URL that is itself a pair's value, after a `?`, `#` or
 *  `/` (`upstream=https://relay/v1#access_token=<token>`): `text` split at PIECE_BREAK, each piece whose first `=` has
 *  a credential name before it held by heldForms. credentialPrefixes finds a pair only after a separator; finding one
 *  after each `/` too would give each of thousands of `token=<a>/` its own value up to the next separator, and hold
 *  their count times the text's length. */
const pieceValues = (text: string): string[] =>
  text.split(PIECE_BREAK).flatMap((piece) => {
    const at = piece.indexOf("=");
    if (at <= 0) return [];
    const name = piece.slice(0, at).split(":").at(-1) ?? "";
    return credentialNamed(decoded(name) ?? name) ? heldForms(piece.slice(at + 1), true) : [];
  });

/** The credentials a header value carries inside it, the union of two reads over the whole value as written: the value
 *  of each `name=value` pair whose name says it is a credential, held at every boundary (credentialPrefixes), and of
 *  each such pair inside a URL's query, fragment or path (pieceValues): a cookie's `session=<token>`, sentry's
 *  `sentry_key=<key>`, a path's `;jsessionid=<id>`, a URL query's or fragment's `session=` or `access_token=`; and the
 *  user, password and key parameters of each URL in it (urlSpans, urlCredentials: a DSN's `https://<key>@host/1`, a
 *  relay's whole `user:pa;ss`). A URL only adds readings: the pair read covers its text too. A value that escapes its
 *  slashes (JSON's `https:\/\/`) is read again with them plain, and what that finds is held both ways. A pair named like
 *  no credential (`theme=dark`) is not taken. */
const innerCredentials = (value: string): string[] => {
  const read = (text: string): string[] => {
    const queriesRead: QueriesRead = { spans: new Set(), left: QUERY_BUDGET };
    return [
      ...credentialPrefixes(text),
      ...pieceValues(text),
      ...urlSpans(text).flatMap(({ start, end }) => urlCredentials(text, start, end, queriesRead)),
    ];
  };
  if (!value.includes("\\/")) return read(value);
  return [...read(value), ...read(value.replace(/\\\//g, "/")).flatMap((found) => [found, found.replace(/\//g, "\\/")])];
};

/** The OTLP exporter's header values `env` names (OTEL_EXPORTER_OTLP_HEADERS, OTEL_EXPORTER_OTLP_TRACES_HEADERS and
 *  OTEL_EXPORTER_OTLP_LOGS_HEADERS: a tracing backend's key is one), at any length (keptSecrets floors them for the held list; otlpHeaderCut does not),
 *  but those of a header OTLP_PLAIN_HEADERS names, and, for the held list (`held`), those OTLP_CUT_ONLY_HEADERS names.
 *  Each is held as written (percent-encoded) and as sent (decoded); and as the SDK reads the same variable, which it
 *  merges under ours (`headers`, tracer.ts exporterConfig) and which drops a `;` and what follows it, so a part ours
 *  can't decode still sends that much; and, under a credential-named header (credentialNamed) or after a known auth
 *  scheme (KNOWN_SCHEME), each of those without its first word (AUTH_SCHEME), the credential alone, as an error may
 *  quote it. For the held list, any other header's value is held whole, never its tail alone; for the cut (`held`
 *  false), every value is taken without any first word too, since cutting more of the tracer's own lines costs
 *  nothing. Under any header, each credential a value carries inside it (innerCredentials: a credential-named
 *  `name=value` pair's value, a URL's user, password and key parameters) is taken alone too. A part whose name can't
 *  be decoded is held. Commas split the variable, so a comma inside a value must be written `%2C`. */
export const otlpHeaderValues = (env: NodeJS.ProcessEnv, held: boolean): string[] =>
  [env.OTEL_EXPORTER_OTLP_HEADERS, env.OTEL_EXPORTER_OTLP_TRACES_HEADERS, env.OTEL_EXPORTER_OTLP_LOGS_HEADERS].flatMap((text) =>
    (text ?? "").split(",").flatMap((part) => {
      const at = part.indexOf("=");
      if (at <= 0) return [];
      const rawName = part.slice(0, at).trim();
      const name = decoded(rawName) ?? rawName;
      if (OTLP_PLAIN_HEADERS.includes(name.toLowerCase())) return [];
      if (held && OTLP_CUT_ONLY_HEADERS.includes(name.toLowerCase())) return [];
      const written = part.slice(at + 1).trim();
      const property = written.indexOf(";");
      const forms = [written, ...(property >= 0 ? [written.slice(0, property).trim()] : [])].flatMap((value) => [value, decoded(value) ?? value]);
      const named = credentialNamed(name);
      return forms.flatMap((value) => [value, ...(!held || named || KNOWN_SCHEME.test(value) ? [value.replace(AUTH_SCHEME, "")] : []), ...innerCredentials(value)]);
    })).filter((value) => value.trim() !== "");

/** The credentials the OTLP endpoints `env` names write into their URLs (OTEL_EXPORTER_OTLP_ENDPOINT,
 *  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT and OTEL_EXPORTER_OTLP_LOGS_ENDPOINT; urlCredentials), and the DSN's (SENTRY_DSN:
 *  its key, the user of its URL, from which the OTLP header is made, sentry.ts and otel/sentry-env.ts): a user and password, and the value of each query parameter
 *  whose name says it is one, each as written and decoded. An exporter's error may quote the URL it posted to. */
export const otlpEndpointValues = (env: NodeJS.ProcessEnv): string[] =>
  [env.OTEL_EXPORTER_OTLP_ENDPOINT, env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, env.SENTRY_DSN].flatMap((text) => urlCredentials((text ?? "").trim())).filter((value) => value.trim() !== "");

/** The credentials every URL inside `values` writes into itself (urlSpans, urlCredentials): the password of its
 *  userinfo, a user with no password beside it (a key, KEY_AS_USER long or more), and the value of each query parameter
 *  whose name says it is one, each as written, decoded and as a parser writes it back; each MIN_SECRET long or more,
 *  whitespace aside, so a short one is neither held nor counted as a secret the redactor leaves out (runner/redact.ts
 *  mustSeed). What a store's, a model upstream's, a base URL's or an endpoint's variable carries in its URL is cut wherever
 *  a client quotes it apart from the URL (a driver's error, a parsed URL's password, a header made of it). */
export const urlSeeds = (values: readonly string[]): string[] =>
  values.flatMap((value) => {
    const read = (text: string): string[] => {
      if (!text || !URL_START.test(text)) return [];
      const queriesRead: QueriesRead = { spans: new Set(), left: QUERY_BUDGET };
      return urlSpans(text).flatMap(({ start, end }) => urlCredentials(text, start, end, queriesRead, "keys"));
    };
    // A value that escapes its slashes (JSON's `https:\/\/`) is read again with them plain, and what that finds is held
    // both ways, as innerCredentials reads a header value.
    if (!value.includes("\\/")) return read(value);
    return [...read(value), ...read(value.replace(/\\\//g, "/")).flatMap((found) => [found, found.replace(/\//g, "\\/")])];
  }).filter((value) => value.replace(/\s+/g, "").length >= MIN_SECRET);

/** Every OTLP credential `env` names: its header values (otlpHeaderValues, a cut-only header's only when not `held`) and
 *  its endpoints' (otlpEndpointValues). */
const otlpValues = (env: NodeJS.ProcessEnv, held: boolean): string[] => [...otlpHeaderValues(env, held), ...otlpEndpointValues(env)];

/** `values` and every OTLP credential `env` names (otlpValues: its header values but a cut-only header's, its
 *  endpoints' user, password and key parameters) as the held list keeps them: each MIN_SECRET long or more, whitespace
 *  aside. A shorter one matches too much text by chance to be held, and some readers of the list have no floor of their
 *  own (a number equal to a held value is withheld, key-refusal.ts heldNumber; a source capture refuses a path or file
 *  holding one), so a short header value is on no held list, nor is a dataset's or tenant's (OTLP_CUT_ONLY_HEADERS):
 *  otlpHeaderCut alone cuts it, from the tracer's own lines. */
export const keptSecrets = (values: readonly string[], env: NodeJS.ProcessEnv): string[] =>
  [...new Set([...values, ...otlpValues(env, true)])].filter((value) => value.replace(/\s+/g, "").length >= MIN_SECRET);

const CUT = "[redacted]";

/** Text with every OTLP credential `env` names (otlpValues: its header values, a cut-only header's too, its endpoints'
 *  user, password and key parameters) put as "[redacted]", at any length: the one cut without the MIN_SECRET floor.
 *  The tracer's own lines take it, after the runner's redactor (otel/tracer.ts saidOf), since they are where one can
 *  show: an exporter's error may quote a header it sent or the URL it posted to, and a run's process never holds one.
 *  Every other cut keeps the floor on purpose: a needle of a few characters in every redactor would cut ordinary text
 *  everywhere. Each value is matched exactly as held, and the cut is the union of every place each one stands: at each
 *  character, the longest value (or a "[redacted]" already in the text) starting there is found without being taken,
 *  so a value starting inside another is found too, and the places, which come in order, are merged where they overlap
 *  or touch and each run cut as one "[redacted]". So no character of any held value is left, whichever of two
 *  overlapping values starts first or is longer (the SDK's reading `api_key=<key>` and a key `<key;rest>` quoted as
 *  `api_key=<key;rest>`), and a "[redacted]" already in the text is left whole. One pass over the text, one merge. */
export function otlpHeaderCut(env: NodeJS.ProcessEnv): (text: string) => string {
  const values = [...new Set([CUT, ...otlpValues(env, false)])].sort((a, b) => b.length - a.length);
  if (values.length === 1) return (text) => text;
  const needle = new RegExp(`(?=(${values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}))`, "g");
  return (text) => {
    if (!text) return text;
    const spans: [number, number][] = [];
    for (const found of text.matchAll(needle)) {
      const [start, end] = [found.index, found.index + found[1].length];
      const last = spans.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else spans.push([start, end]);
    }
    let out = "";
    let from = 0;
    for (const [start, end] of spans) {
      out += `${text.slice(from, start)}${CUT}`;
      from = end;
    }
    return out + text.slice(from);
  };
}

/** Every header value of `credentials`: what a secret scan refuses. */
export const mcpSecretValues = (credentials: Record<string, { headers?: Record<string, string> }>): string[] =>
  Object.values(credentials).flatMap((server) => Object.values(server.headers ?? {})).flatMap((value) => [value, value.replace(/^Bearer\s+/i, "")]);



/** The saved sign-in this run's process was handed over its pipe, if any: read by the browser tool alone. */
export function handedSignIn(): { provider: string; ref: string; save: boolean } | undefined {
  try {
    const value = signIn === undefined ? undefined : (JSON.parse(signIn) as { provider?: unknown; ref?: unknown; save?: unknown });
    return value && typeof value.provider === "string" && typeof value.ref === "string" && value.ref && typeof value.save === "boolean" ? { provider: value.provider, ref: value.ref, save: value.save } : undefined;
  } catch {
    return undefined;
  }
}

/** pi-ai's auth context over `env` (one `withSecrets` made): its providers find their keys there, not in process.env. */
export const authContextOf = (env: NodeJS.ProcessEnv) => ({
  env: async (name: string) => env[name],
  fileExists: async (path: string) => existsSync(path.startsWith("~") ? homedir() + path.slice(1) : path),
});

/** How this process got its secrets: over a pipe (`fd`, and whether it closed it), or none was handed over. */
export const handoverState = (): { fd: number; closed: boolean } | undefined => (handed ? { ...handed } : undefined);
