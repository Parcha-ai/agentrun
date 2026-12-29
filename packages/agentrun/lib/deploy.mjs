// `agentrun deploy [AGENT|DIR] --to URL`: an agent's package sent to another AgentRun and made into its agent there. The
// package is a folder (DIR, default the current one: its agent.md, skills/, rules/, evals/ and samples/, the answer's
// schema and a workflow package's workflow file, nothing else of it) or an agent of this install (AGENT, read from its
// export, GET /agents/{id}/package). It is uploaded (POST /templates/import {files}; a plan the target refuses deletes
// the upload this deploy made, so nothing of it is left there), its plan read (apply with dry_run) and printed, applied
// once confirmed (on a terminal, or with --yes), and a lock written: DIR/.agentrun/deploy.json for a folder, a file of
// the CLI's config (deploy.<hash>.json, by this install's address and the agent's id) for an install's agent. The lock names the target,
// the agent and its revision, and the package's sha256: the next deploy of the same package is up to date and sends
// nothing that writes (unless --force, which applies it again); a changed one writes the agent's next revision; one
// whose target was edited since the lock is refused unless --force. `deploy rollback` makes the agent's previous
// revision current; `deploy delete` deletes the agent there and the lock here.
// Exit codes: 0 done or up to date, 2 refused (bad input, a link in the folder, edited on
// the target, not confirmed), 3 not runnable yet (keys or MCP servers the target lacks: nothing is made, the setup page
// printed when the target gives one), 1 the target refused otherwise or could not be reached, or deployed but
// --pause-source left a schedule on, 4 no token for it, 5 an operation the target does not offer.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { createInterface } from "node:readline/promises";
import { callerIn, configFileOf, servesCaller } from "./login.mjs";
import { toUrl } from "./target.mjs";

/** What of a folder its package is, as the target reads it (its readPackage reads nothing else): agent.md, these trees,
 *  and the answer's schema file the manifest names at the folder's root. */
const MANIFEST = "agent.md";
const TREES = ["skills", "rules", "evals", "samples"];
const LOCK_DIR = ".agentrun";
/** What an upload's body takes, all its files together, evals/ and samples/ among them (the server's import limit, its
 *  IMPORT_LIMITS.packageBytes): refused here before anything is read past it. The limits every target's check holds a
 *  package to (each file and the files together outside evals/, and how many files) are the server's own numbers,
 *  read from its manifest module (serverReader). */
const MAX_BYTES = 8 * 1024 * 1024;
const LOCK_FIELDS = ["target", "agent_id", "revision_id", "package_sha256", "deployed_at"];
/** A hold's folder left empty this long (tryHold): its maker ended before naming itself. */
const HOLD_EMPTY_MS = 60_000;

/** A request's refusal already said on stderr: the command ends with `code`; `status` is the refusal's HTTP status. */
class Stopped {
  constructor(code, status) {
    this.code = code;
    this.status = status;
  }
}

/** A package's sha256: hex over its files sorted by path, each `path NUL bytes NUL` (the server's for an upload). */
export function packageSha256(files) {
  const hash = createHash("sha256");
  for (const path of [...files.keys()].sort()) hash.update(path).update("\0").update(files.get(path)).update("\0");
  return hash.digest("hex");
}

/** The server's manifest module (its `manifest` export; the server is this package's dependency, at the release's own
 *  version): its reader, so agent.md is read here as the target reads it, and a package's bounds, so a package over
 *  them is refused here with nothing sent. Loaded for a folder's deploy alone. */
async function serverReader(fail) {
  // Loaded here: start.mjs loads cli.mjs, which loads this module.
  const { SERVE_PACKAGE } = await import("./start.mjs");
  try {
    return await import(`${SERVE_PACKAGE}/manifest`);
  } catch {
    throw fail(2, `AgentRun's server (${SERVE_PACKAGE}) is not installed beside this command, and it is the server's reader that reads agent.md: nothing was sent.`);
  }
}

/** The answer's schema file agent.md names (`output: {schema}`) when it is a file at the package's root other than
 *  agent.md. One under skills/, rules/ or evals/ goes with its tree, and the target takes no other folder. None when
 *  the manifest names none or does not parse: the target refuses it then, in its own words. */
function rootSchemaOf(manifest, manifestOf) {
  const schema = manifestOf(manifest.toString("utf8"))?.output?.schema;
  // A hidden name (".", "..", ".answer.json") is none: the target reads no hidden file, as templates.ts holds it.
  return typeof schema === "string" && /^[^/\\]+$/.test(schema) && !schema.startsWith(".") && schema !== MANIFEST ? schema : undefined;
}

/** The workflow file agent.md names (`workflow:`, a workflow package's agent): a JSON file in the package, at its root or
 *  in a folder of it, by a relative path with `/` between its parts. A path that could reach past the package (a
 *  backslash, absolute on POSIX or Windows, a drive letter, or one that resolves outside `dir`) refuses the deploy before
 *  anything is read. None when the manifest names none, names one the target reads no file at (hidden or with an empty
 *  part, as templates.ts holds it), or does not parse: the target refuses it then, in its own words. */
function workflowFileOf(manifest, manifestOf, dir, fail) {
  const workflow = manifestOf(manifest.toString("utf8"))?.workflow;
  if (typeof workflow !== "string") return undefined;
  const inside = relative(resolve(dir), resolve(dir, workflow));
  const escapes = workflow.includes("\\") || posix.isAbsolute(workflow) || win32.isAbsolute(workflow) || /^[A-Za-z]:/.test(workflow) || inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  if (escapes) throw fail(2, `agent.md names its workflow at ${JSON.stringify(workflow)}, which is no path inside the package (a relative path with / between its folders): nothing was read or sent.`);
  const parts = workflow.split("/");
  return workflow.endsWith(".json") && parts.every((part) => part !== "" && !part.startsWith(".")) && workflow !== MANIFEST ? workflow : undefined;
}

/** A folder's package by path, each file its bytes: agent.md, the skills/, rules/, evals/ and samples/ trees, the
 *  answer's schema file the manifest names at the root, and the workflow file it names (a workflow package's agent).
 *  Nothing else of the folder is sent (a .env, a key, a README, another folder), nor a hidden file or folder inside the
 *  trees: `hidden` names each one left out, at the top or in a tree (a hidden folder once, never what it holds; this
 *  CLI's own .agentrun/ is not named). No agent.md, a symbolic link, anything that is neither a file nor a folder, or a
 *  package over a size bound every target's check holds it to, refuses the deploy with nothing sent. Only those bounds are checked here: the rest of a package is the target's to
 *  check, so a newer target may take what this CLI's server would refuse. */
async function readFolder(dir, fail) {
  const { manifestOf, MAX_FILE_BYTES, MAX_PACKAGE_BYTES, MAX_PACKAGE_FILES } = await serverReader(fail);
  const files = new Map();
  const hidden = [];
  const leftOut = (rel, entry) => hidden.push(`${rel}${entry.isDirectory() ? "/" : ""}`);
  let bytes = 0;
  // The files an agent is given, as the target's check counts them: every file but evals/'s and samples/'s, and the
  // answer's schema the manifest names wherever it is. Each is held to MAX_FILE_BYTES and all of them to
  // MAX_PACKAGE_BYTES together; a file under evals/ or samples/ is held to the import's MAX_BYTES alone (the target gives
  // each its own, larger bound).
  let agentBytes = 0;
  let answerSchema;
  const agents = (rel) => !(rel.startsWith("evals/") || rel.startsWith("samples/")) || rel === answerSchema;
  /** Why `rel`, of `size` bytes, takes the package past a bound (the check's own words; the import's for its body). */
  const over = (rel, size) => {
    const check = agents(rel) && size > MAX_FILE_BYTES ? `${rel}: is over ${MAX_FILE_BYTES} bytes, a package file's limit` : agents(rel) && agentBytes + size > MAX_PACKAGE_BYTES ? `the package's files are over ${MAX_PACKAGE_BYTES} bytes together, POST /v2/agents' own limit` : undefined;
    if (check) return `The package does not check, so nothing was sent: ${check}.`;
    return bytes + size > MAX_BYTES ? `The package's files are over the ${MAX_BYTES} bytes an import keeps: nothing was sent.` : undefined;
  };
  const entryOf = (rel) => {
    try {
      return lstatSync(join(dir, rel));
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    }
  };
  const take = (rel, entry) => {
    if (entry.isSymbolicLink()) throw fail(2, `${rel} is a symbolic link: a package holds files and folders alone, so nothing was sent.`);
    if (entry.isDirectory()) {
      // A hidden file or folder (.env, .DS_Store) is never part of a package: the target leaves it out too.
      for (const one of readdirSync(join(dir, rel), { withFileTypes: true })) {
        if (one.name.startsWith(".")) leftOut(`${rel}/${one.name}`, one);
        // Its own lstat, for its size: a directory's entry has none, and the size is checked before the file is read.
        else take(`${rel}/${one.name}`, lstatSync(join(dir, rel, one.name)));
      }
      return;
    }
    if (!entry.isFile()) throw fail(2, `${rel} is neither a file nor a folder: a package holds files and folders alone, so nothing was sent.`);
    if (files.size >= MAX_PACKAGE_FILES) throw fail(2, `The package holds over ${MAX_PACKAGE_FILES} files: nothing was sent.`);
    // Its size before it is read, and its bytes as read (a file that grew meanwhile).
    const before = over(rel, entry.size);
    if (before) throw fail(2, before);
    const data = readFileSync(join(dir, rel));
    const read = over(rel, data.length);
    if (read) throw fail(2, read);
    bytes += data.length;
    if (agents(rel)) agentBytes += data.length;
    files.set(rel, data);
  };
  const manifest = entryOf(MANIFEST);
  if (!manifest || manifest.isDirectory()) throw fail(2, `${dir} has no agent.md: a package is a folder with agent.md (its manifest in the front matter, the agent's instructions in the body), so nothing was sent.`);
  take(MANIFEST, manifest);
  // Its path checked before any other file is read: one that reaches past the package refuses the deploy here.
  const workflow = workflowFileOf(files.get(MANIFEST), manifestOf, dir, fail);
  const named = manifestOf(files.get(MANIFEST).toString("utf8"))?.output?.schema;
  if (typeof named === "string") answerSchema = named;
  for (const tree of TREES) {
    const entry = entryOf(tree);
    if (entry && !entry.isFile()) take(tree, entry);
  }
  const schema = rootSchemaOf(files.get(MANIFEST), manifestOf);
  const entry = schema === undefined ? undefined : entryOf(schema);
  if (entry && !entry.isDirectory()) take(schema, entry);
  // A workflow package's agent is the workflow file agent.md names, wherever in the package it is. One in a tree went
  // with it; a folder on its way that is a link is refused as take() refuses one, so no file outside the package is sent.
  if (workflow !== undefined && !files.has(workflow)) {
    const parts = workflow.split("/");
    const folders = parts.slice(0, -1).map((_, at) => parts.slice(0, at + 1).join("/"));
    const way = folders.map((rel) => [rel, entryOf(rel)]);
    const link = way.find(([, one]) => one?.isSymbolicLink());
    if (link) throw fail(2, `${link[0]} is a symbolic link: a package holds files and folders alone, so nothing was sent.`);
    const file = way.every(([, one]) => one?.isDirectory()) ? entryOf(workflow) : undefined;
    if (file && !file.isDirectory()) take(workflow, file);
  }
  for (const one of readdirSync(dir, { withFileTypes: true })) if (one.name.startsWith(".") && one.name !== LOCK_DIR) leftOut(one.name, one);
  return { files, hidden: hidden.sort() };
}

/** The files as an upload sends them: text as it is, unless JSON's escapes make it longer than base64 would (a file of
 *  newlines or control characters), and any other bytes base64. So the body stays within the base64 size the server's
 *  upload limit allows for. */
export const filesBody = (files) => [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, data]) => {
  const text = data.toString("utf8");
  const base64 = data.toString("base64");
  return Buffer.from(text, "utf8").equals(data) && Buffer.byteLength(JSON.stringify(text)) <= base64.length + 2 ? { path, encoding: "utf8", content: text } : { path, encoding: "base64", content: base64 };
});

/** The package folder `dir` as a deploy uploads it (POST /templates/import's `files`); `fail(code, message)` makes the
 *  refusal a folder that is no package throws. */
export const packageFiles = async (dir, fail) => filesBody((await readFolder(dir, fail)).files);

/** A lock read back from its file's text (none when there is no file): its fields as written, or a refusal naming the
 *  file. */
export function lockOf(text, file, fail) {
  if (text === undefined) return undefined;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const ok = value && typeof value === "object" && ["target", "agent_id", "revision_id"].every((field) => typeof value[field] === "string") && (value.package_sha256 === null || typeof value.package_sha256 === "string");
  if (!ok) throw fail(2, `${file} is not a deploy lock (target, agent_id, revision_id, package_sha256): fix or remove it.`);
  return Object.fromEntries(LOCK_FIELDS.map((field) => [field, value[field] ?? null]));
}

const writeAtomic = (file, text, mode) => {
  mkdirSync(dirname(file), { recursive: true, ...(mode ? { mode: 0o700 } : {}) });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, mode ? { mode } : {});
  renameSync(temp, file);
};

/** A hold on `held`: a folder made only where none is, holding one empty file named for its process (`host-pid`).
 *  Answers `{release}`, or `{owner}` (the process holding it; none while its maker has yet to name itself). A hold left
 *  by an ended process of this machine is taken, and no live one is ever touched: the ended one's file is removed by
 *  its name alone, the folder only by whoever removed that file (rmdir keeps a folder that holds anything), and a
 *  release removes only its own. A folder left empty (its maker ended before naming itself) is taken once
 *  HOLD_EMPTY_MS old. The parent is made again if another command's cleanup removed it meanwhile. `alive` says whether
 *  a pid runs (cli.mjs). */
function tryHold(held, alive) {
  const host = hostname();
  const me = `${host}-${process.pid}`;
  for (let tries = 0; tries < 5; tries++) {
    try {
      mkdirSync(dirname(held), { recursive: true });
      mkdirSync(held);
      writeFileSync(join(held, me), "", { flag: "wx" });
      return {
        release() {
          rmSync(join(held, me), { force: true });
          try {
            rmdirSync(held);
          } catch {
            // not ours to remove
          }
        },
      };
    } catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error;
    }
    let names;
    let age;
    try {
      names = readdirSync(held);
      age = Date.now() - statSync(held).mtimeMs;
    } catch {
      continue; // let go of meanwhile
    }
    if (!names.length) {
      if (age < HOLD_EMPTY_MS) return { owner: undefined };
      try {
        rmdirSync(held);
      } catch {
        // named meanwhile
      }
      continue;
    }
    const at = names[0].lastIndexOf("-");
    const owner = { host: names[0].slice(0, at), pid: Number(names[0].slice(at + 1)) };
    if (owner.host !== host || !(owner.pid > 0) || alive(owner.pid)) return { owner };
    try {
      rmSync(join(held, names[0]));
    } catch {
      continue; // another took it first
    }
    try {
      rmdirSync(held);
    } catch {
      // named meanwhile
    }
  }
  return { owner: undefined };
}

/** One command at a time per source (its hold: tryHold), so two deploys of one source never both read no lock and each
 *  make an agent. Another process's refuses the command (exit 2) with nothing sent. Answers its letting go. */
function holdSource(held, cli) {
  const { release, owner } = tryHold(held, cli.alive);
  if (release) return release;
  throw cli.fail(2, `Another agentrun deploy of this source is running${owner ? ` (process ${owner.pid}${owner.host === hostname() ? "" : ` on ${owner.host}`})` : ""}: try again once it ends, or remove ${held} if none is. Nothing was sent.`);
}

/** A folder's lock: DIR/.agentrun/deploy.json. Either a symbolic link is refused (nothing sent): the lock would be
 *  another folder's, which deploy, rollback and delete would then act on. */
function folderLock(dir, cli) {
  const fail = cli.fail;
  for (const rel of [".agentrun", ".agentrun/deploy.json"]) {
    let linked = false;
    try {
      linked = lstatSync(join(dir, rel)).isSymbolicLink();
    } catch {
      // not there
    }
    if (linked) throw fail(2, `${rel} is a symbolic link: a folder's deploy lock is its own file, so nothing was sent.`);
  }
  const file = join(dir, ".agentrun", "deploy.json");
  return {
    file,
    hold() {
      const release = holdSource(`${file}.held`, cli);
      return () => {
        release();
        try {
          rmdirSync(dirname(file));
        } catch {
          // it holds the lock, or something else of its owner's: kept
        }
      };
    },
    read: () => lockOf(existsSync(file) ? readFileSync(file, "utf8") : undefined, file, fail),
    write: (lock) => writeAtomic(file, `${JSON.stringify(lock, null, 2)}\n`),
    remove: () => rmSync(file, { force: true }),
  };
}

/** The CLI's own deploy files, in its config folder (made 0700): each install agent's lock (installLock), and under
 *  deploy-targets/ an empty file for each address a deploy was sent to from here, named by the address's sha256 (a
 *  folder lock's target is trusted by it: targetFor). Each is a file of its own written whole, so two CLIs deploying at
 *  once never write back what the other changed. Each is read as a private file of this user's (cli.mjs privateFile). */
function cliFiles(env, cli) {
  const dir = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentrun");
  const marker = (target) => join(dir, "deploy-targets", createHash("sha256").update(target).digest("hex"));
  return {
    dir,
    knows: (target) => cli.privateFile(marker(target)) !== undefined,
    learn(target) {
      mkdirSync(dirname(marker(target)), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(marker(target), "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    },
  };
}

/** An install agent's lock: the CLI's own file for `<install's address> <agent id>`, deploy.<hash>.json (0600), held by
 *  deploy.<hash>.held beside it. */
function installLock(env, cli, source, agentId) {
  const { dir } = cliFiles(env, cli);
  const name = `deploy.${createHash("sha256").update(`${source} ${agentId}`).digest("hex").slice(0, 16)}`;
  const file = join(dir, `${name}.json`);
  return {
    file,
    hold() {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return holdSource(join(dir, `${name}.held`), cli);
    },
    read: () => lockOf(cli.privateFile(file), file, cli.fail),
    write: (lock) => writeAtomic(file, `${JSON.stringify(lock, null, 2)}\n`, 0o600),
    remove: () => rmSync(file, { force: true }),
  };
}

/** Where a deploy may send this CLI's key: an address `--to` names, else the lock's target. An install agent's lock is
 *  the CLI's own; a folder's comes with the folder, so one from elsewhere can name any address: its target is used only
 *  where this CLI has deployed before (cliFiles `knows`) or it is AgentRun cloud, else `--to` must name it. */
function targetFor({ values, env, cli }, from, lock, fail) {
  if (values.to !== undefined) return toOf(cli, values.to, env);
  if (lock === undefined || from.kind !== "folder") return lock?.target;
  if (lock.target === toOf(cli, "cloud", env) || cliFiles(env, cli).knows(lock.target)) return lock.target;
  throw fail(2, `${from.lock.file} names ${lock.target} as its target, an address this CLI has not deployed to: pass --to ${lock.target} to deploy there. Nothing was sent (a lock comes with its folder, and the deploy sends your API key to its target).`);
}

/** The exit code of a target's refusal of a deploy's own: 3 for a package not runnable there, 2 for one it refused as
 *  given (its input, a stale revision, a trigger name another owns). Any other is the CLI's own (clientOf's refused: 4
 *  for the token, 5 for an operation the target lacks). */
const exitOf = (status, code) => (status === 409 && code === "agent_not_runnable" ? 3 : status === 422 || status === 412 || (status === 409 && code === "name_taken") ? 2 : undefined);

/** Requests to one AgentRun (`base`, else the one every command finds), with its token (the CLI's custody: targetOf,
 *  clientOf): `call(method, path, body?, allow?)` answers `{status, value}`, or prints the refusal as every command does
 *  (clientOf's refused) and stops with its exit code. A server not reached is exit 1 here: 3 is a package not
 *  runnable. `ask(method, path, body?, {ms}?)` is for a request the command carries on past: `{value}`, or `{why}` it
 *  got none (the status and the error's message, or the server not reached, or no answer within `ms`, its body too),
 *  nothing printed. */
function remote(cli, values, env, io, base) {
  const target = cli.targetOf(base === undefined ? values : { ...values, "base-url": base }, env);
  const client = cli.clientOf(target, io);
  const send = async (method, path, body, signal) => {
    let response;
    let bytes;
    try {
      response = await client.fetch(path, { method, signal, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
      // The body's read too: an answer whose connection closes after its headers is a server not reached, as one that
      // never answered is.
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      // Only the cause's code: a fetch error's message can quote a header, the token's among them.
      return { unreached: error?.cause?.code ?? error?.name };
    }
    let value;
    try {
      value = bytes.length ? JSON.parse(bytes.toString("utf8")) : undefined;
    } catch {
      value = undefined;
    }
    return { response, bytes, value };
  };
  const ask = async (method, path, body, { ms } = {}) => {
    const { response, value, unreached } = await send(method, path, body, ms === undefined ? undefined : AbortSignal.timeout(ms));
    if (unreached !== undefined) return { why: `not reached: ${unreached}` };
    // A 2xx with no JSON is no answer to read: an empty list read off it would be a guess.
    if (response.ok) return value === undefined && response.status !== 204 ? { why: `${response.status} with no JSON` } : { value };
    return { status: response.status, why: `${response.status}${typeof value?.error?.message === "string" ? `: ${value.error.message}` : ""}` };
  };
  const call = async (method, path, body, allow = []) => {
    const { response, bytes, value, unreached } = await send(method, path, body);
    if (unreached !== undefined) throw cli.fail(1, `Cannot reach ${target.base} (${unreached}).`);
    if (response.ok || allow.includes(response.status)) {
      if (response.ok && response.status !== 204 && value === undefined) throw cli.fail(1, `${method} ${path} on ${target.base} answered ${response.status} with no JSON.`);
      return { status: response.status, value };
    }
    const exit = client.refused(response, bytes);
    throw new Stopped(exitOf(response.status, value?.error?.code) ?? exit, response.status);
  };
  return { base: target.base, call, ask };
}

const enc = encodeURIComponent;
const say = (io, line) => io.stderr.write(`${line}\n`);
/** The API base of the server `agentrun login` signed this CLI in to (base_url in its config file), checked as every
 *  base URL is; undefined when it is signed in nowhere. A config file that is not one is left to targetOf to refuse. */
function signedInTo(cli, env) {
  const file = configFileOf(env);
  let config;
  try {
    config = JSON.parse(cli.privateFile(file) ?? "null");
  } catch {
    return undefined;
  }
  return typeof config?.base_url === "string" ? cli.baseOf(config.base_url, `base_url in ${file}`) : undefined;
}

/** `--to` as an API base (target.mjs toUrl), checked as every base URL is (exit 2 naming --to). */
const toOf = (cli, given, env) => cli.baseOf(toUrl(given, env), "--to");

/** Yes on a terminal, or --yes: false means the command stops (exit 2) with `asked` said. */
async function confirmed(io, values, question, offTerminal) {
  if (values.yes) return true;
  if (!io.stdin.isTTY) return say(io, offTerminal), false;
  const rl = createInterface({ input: io.stdin, output: io.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/** What a deploy target that sets up triggers itself (a backend in front of an install that does not make them, as an
 *  API-only install does not make a Composio trigger) says it did with each, by name: `triggers_set_up` on its apply's
 *  answer, and on its plan's (beside `plan` or in it), each `{name, made, enabled?, reason?, message?}`. Its word stands
 *  over the install's: a trigger it made is never said skipped, whatever the install's plan or warning says, and one it
 *  did not make is said skipped in its words. A trigger it says nothing of keeps the install's word. */
function setUpBy(answer) {
  const listed = Array.isArray(answer?.triggers_set_up) ? answer.triggers_set_up : Array.isArray(answer?.plan?.triggers_set_up) ? answer.plan.triggers_set_up : [];
  const said = new Map();
  for (const one of listed) {
    if (one === null || typeof one !== "object" || typeof one.name !== "string" || typeof one.made !== "boolean") continue;
    const name = one.name.trim();
    if (name && !said.has(name)) said.set(name, one);
  }
  return said;
}

const textOf = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** Why the target says it did not make `trigger` (setUpBy): its message, else its reason in a sentence of the CLI's. */
const unmadeWhy = (base, trigger, said) => textOf(said.message) ?? `${base} did not set up the trigger ${trigger.name} (${trigger.kind})${textOf(said.reason) ? `: ${textOf(said.reason)}` : ""}.`;

/** The workspace a deploy acts in, as the target names it: GET /caller's `workspace` (caller/1), where the target's
 *  capabilities say it serves the route. Null where it does not, where it names none (this machine's server, for its own
 *  token), or where the read fails in any way: the deploy goes on, naming no workspace. */
async function workspaceOf(to) {
  if (!(await servesCaller(to.base))) return null;
  const { value } = await to.ask("GET", "/caller", undefined, { ms: OPTIONAL_READ_MS });
  return callerIn(value)?.workspace ?? null;
}

/** ` in the workspace "NAME" (ID)` for a named workspace (its id once, where it is its name too), else nothing. */
const inWorkspace = (workspace) => (workspace ? ` in the workspace "${workspace.name}"${workspace.id === workspace.name ? "" : ` (${workspace.id})`}` : "");

/** How long a read the deploy can do without (the caller's workspace, the console page) may take, its answer's body
 *  too: past it the deploy goes on without it. */
const OPTIONAL_READ_MS = 5_000;

/** The agent's console page as the target answers it (GET /agents/{id} `console_url`), else null: a read that fails
 *  takes nothing back from a deploy already applied. */
async function consoleUrlOf(to, agentId) {
  const { value } = await to.ask("GET", `/agents/${enc(agentId)}`, undefined, { ms: OPTIONAL_READ_MS });
  return typeof value?.console_url === "string" ? value.console_url : null;
}

/** The plan's lines, as the deploy prints them before it applies anything. A trigger the target says it sets up
 *  (setUpBy) is planned made where the install's plan skips it; one it says it does not is skipped in its words. */
function planLines(base, template, sha, plan, grants, setUp = new Map(), workspace = null) {
  const rows = [];
  rows.push([plan.action === "revise" ? "~" : "+", "agent", template.name, plan.action === "revise" ? `revise ${plan.agent_id}` : "new"]);
  for (const name of plan.missing_secrets) rows.push(["!", "key", name, "missing: add it on the target"]);
  for (const need of plan.unmatched_mcp) rows.push([need.required ? "!" : "?", "tools", `${need.toolkit} (${need.source})`, need.required ? "missing: save a server of it on the target" : "missing: the agent runs without them"]);
  for (const tool of grants) rows.push(["+", "grant", tool, "allowed"]);
  for (const trigger of plan.triggers) {
    const said = trigger.action === "remove" ? undefined : setUp.get(trigger.name);
    if (said?.made === false) rows.push(["!", "trigger", trigger.name, `${trigger.kind} skipped: ${unmadeWhy(base, trigger, said)}`]);
    else if (said?.made && trigger.action === "skip") rows.push(["+", "trigger", trigger.name, `${trigger.kind} (the target sets it up)`]);
    else {
      const mark = { create: "+", update: "~", remove: "-", skip: "!" }[trigger.action] ?? "?";
      rows.push([mark, "trigger", trigger.name, `${trigger.kind}${trigger.action === "skip" ? ` skipped: ${trigger.reason ?? ""}` : trigger.reason ? ` (${trigger.reason})` : ""}`]);
    }
  }
  if (plan.computer) rows.push([" ", "computer", plan.computer.kind, plan.computer.provider ?? ""]);
  const width = Math.max(...rows.map(([, , name]) => name.length));
  // What the apply would warn of (a model with no price here under the package's budget, a key each run must bring, ...),
  // each on a line of its own below the rows, before anything is applied. An MCP need with no server here is a row above.
  const warned = (Array.isArray(plan.warnings) ? plan.warnings : []).filter((one) => typeof one?.message === "string" && !String(one.field ?? "").startsWith("mcp."));
  return [`Plan for ${base}${inWorkspace(workspace)} (${template.id}, sha256 ${sha.slice(0, 12)}):`, ...rows.map(([mark, kind, name, what]) => `  ${mark} ${kind.padEnd(8)} ${name.padEnd(width)}  ${what}`.trimEnd()), ...warned.map((one) => `  ! Warning (${one.field}): ${one.message}`)];
}

/** What the command deploys: a folder's files, or an install agent's export; its lock; and, for an install agent, the
 *  install it came from. */
async function sourceOf({ values, args, env, io, cli, releases }, fail) {
  const given = args[0] ?? ".";
  const dir = resolve(given);
  if (existsSync(dir) && statSync(dir).isDirectory()) {
    if (values["pause-source"]) throw fail(2, "--pause-source is for an agent deployed from an install (agentrun deploy AGENT_ID): a folder has no schedules running anywhere.");
    // A lock this CLI writes teaches it the target (cliFiles), so the next deploy of the folder needs no --to.
    const lock = folderLock(dir, cli);
    releases.push(lock.hold());
    const write = (written) => (lock.write(written), cliFiles(env, cli).learn(written.target));
    const files = async () => {
      const { files, hidden } = await readFolder(dir, fail);
      if (hidden.length) say(io, `Left out, hidden: ${hidden.join(", ")}`);
      return files;
    };
    return { kind: "folder", dir, lock: { ...lock, write }, files };
  }
  if (/[\\/]/.test(given) || given.startsWith(".")) throw fail(2, `${given} is not a folder: deploy takes a package folder or an agent id of this install.`);
  // The install the agent is on: --base-url, else as every command finds it; never with AGENTRUN_API_KEY, which is the
  // target's token here.
  const source = remote(cli, values, { ...env, AGENTRUN_API_KEY: "" }, io, undefined);
  const lock = installLock(env, cli, source.base, given);
  releases.push(lock.hold());
  return {
    kind: "agent",
    agentId: given,
    source,
    lock,
    async files() {
      // No such agent here, or one this install does not export (409 not_exportable: a workflow, an agent with no
      // revision, one another system owns): refused as given, as `agentrun export` refuses it.
      const { status, value } = await source.call("GET", `/agents/${enc(given)}/package`, undefined, [404, 409, 422]);
      if (status !== 200) throw fail(2, `${source.base} does not export ${given}: ${value?.error?.message ?? status}. Nothing was sent.`);
      const blocked = Array.isArray(value?.report?.blocked) ? value.report.blocked : [];
      if (blocked.length) {
        for (const one of blocked) say(io, `  ! ${one.kind} ${one.name}: ${one.reason}`);
        throw fail(2, `The agent ${given} can't be deployed as it is: its export blocks on what is listed above. Nothing was sent.`);
      }
      for (const one of Array.isArray(value?.report?.remade) ? value.report.remade : []) say(io, `  ~ ${one.kind} ${one.name}: ${one.reason}`);
      if (!Array.isArray(value?.files)) throw fail(1, `The agent ${given}'s export holds no files.`);
      const files = new Map(value.files.map((file) => [file.path, Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8")]));
      if (typeof value.sha256 === "string" && value.sha256 !== packageSha256(files)) throw fail(1, `The agent ${given}'s export names a sha256 its files do not have.`);
      return files;
    },
  };
}

/** The schedules of the install agent that still fire there: turned off with --pause-source, else warned of. The deploy
 *  is done by now, so an install that refuses its trigger routes (a front door without them), is not reached, or answers
 *  with no list of triggers is said and the deploy stands: a schedule it could not read or turn off is never said to be
 *  paused. Its exit code: 1 when --pause-source left any schedule unread or unpaused, said after the deploy; else 0. */
async function sourceSchedules(io, from, values) {
  const pause = values["pause-source"];
  const where = from.source.base;
  const unpaused = () => {
    if (!pause) return 0;
    say(io, `--pause-source did not pause every schedule of the agent on ${where}: the deploy stands, and each schedule not said paused above still fires there.`);
    return 1;
  };
  const listed = await from.source.ask("GET", "/triggers");
  const why = listed.why ?? (Array.isArray(listed.value?.triggers) ? undefined : "200 with no list of triggers");
  if (why) {
    say(io, `Warning: the agent's schedules on ${where} could not be read ${pause ? "or paused " : ""}(${why}): any it has still run there, so each fires in both places.`);
    return unpaused();
  }
  const live = listed.value.triggers.filter((one) => (one.agent_id ?? one.target?.agent_id) === from.agentId && one.source?.kind === "schedule" && one.enabled);
  if (!live.length) return 0;
  if (!pause) {
    say(io, `Warning: the agent's schedules (${live.map((one) => one.name).join(", ")}) still run on ${where}, so each fires in both places. --pause-source turns them off there.`);
    return 0;
  }
  let left = 0;
  for (const one of live) {
    const paused = await from.source.ask("PATCH", `/triggers/${enc(one.id ?? one.trigger_id)}`, { enabled: false });
    if (paused.why) left += 1;
    say(io, paused.why ? `Warning: ${one.name} could not be paused on ${where} (${paused.why}): it still runs there, so it fires in both places.` : `Paused ${one.name} on ${where}.`);
  }
  return left ? unpaused() : 0;
}

/** After the target refused a deploy's plan (its refusal already said, with HTTP status `status`): the upload this
 *  deploy made there, deleted, so a refused deploy leaves no template behind. Only one the import says it made
 *  (`replaced: null`): one that replaced an earlier upload of the name, or whose answer does not say, is kept, as is one
 *  another upload replaced since (a 412: the template under the id is that one's now). The delete names the upload's
 *  sha, so a target that has stored another upload of the name since keeps it (412, said in nothing). A delete the
 *  target refuses otherwise is said after the refusal, whose exit code stands. */
async function dropUpload(io, to, imported, status) {
  if (imported.replaced !== null || imported.stored === false || status === 412) return;
  const { id, sha } = imported.template;
  const path = `/templates/${enc(id)}${typeof sha === "string" ? `?sha=${enc(sha)}` : ""}`;
  const { status: answered, why } = await to.ask("DELETE", path);
  if (why && answered !== 412) say(io, `The upload ${id} this deploy made is still on ${to.base}: its delete was refused (${why}). DELETE ${path} there removes it.`);
}

async function deploy(ctx) {
  const { values, env, io, cli } = ctx;
  const fail = cli.fail;
  const from = await sourceOf(ctx, fail);
  const files = await from.files();
  const sha = packageSha256(files);
  let parameters;
  if (values.params !== undefined) {
    try {
      parameters = JSON.parse(readFileSync(values.params, "utf8"));
    } catch (error) {
      throw fail(2, `--params ${values.params}: ${error.code === "ENOENT" ? "no such file" : error instanceof SyntaxError ? "not JSON" : `cannot be read (${error.code})`}.`);
    }
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) throw fail(2, `--params ${values.params} is not a JSON object of the package's parameters.`);
  }
  const prior = from.lock.read();
  // A folder's first deploy with no --to goes to the server this CLI is signed in to, and says so. An agent of an install
  // is not given one: the install it comes from is found as every command finds its server, the sign-in among them.
  const signedIn = values.to === undefined && !prior && from.kind === "folder" ? signedInTo(cli, env) : undefined;
  const base = targetFor(ctx, from, prior, fail) ?? signedIn;
  if (base === undefined) {
    throw fail(2, `Where to? Pass --to URL (cloud, or an AgentRun's address)${from.kind === "folder" ? ", or sign in with `agentrun login --to URL` and a deploy goes to that server" : ""}; a deploy after the first reads it from ${from.lock.file}.`);
  }
  if (signedIn !== undefined) say(io, `To ${base}, the server this CLI is signed in to (agentrun login); --to URL names another.`);
  let lock = prior && prior.target === base ? prior : undefined;
  // --agent: the target's agent this deploy is for where no lock here names one there, by its id, or `new` for another.
  // With a lock it may name only the lock's agent while that agent is there: a deploy never moves to another agent on its
  // own. A lock whose agent this sign-in can't read on the target is no lock for this: --agent picks the agent, as with
  // none. Such an agent is never called gone: a target answers another workspace's agent as it answers a deleted one (a
  // 404, or a 403 or 410), so it may well be there for the sign-in that wrote the lock.
  const picked = values.agent;
  if (picked !== undefined && !picked.trim()) throw fail(2, "--agent takes the id of an agent on the target, or new.");
  if (prior && !lock) say(io, `The lock names ${prior.target}; this deploy is to ${base}, so it makes the agent there and the lock names it after.`);
  const to = remote(cli, values, env, io, base);
  if (picked !== undefined && lock && picked !== lock.agent_id) {
    const { status } = await to.call("GET", `/agents/${enc(lock.agent_id)}`, undefined, [403, 404, 410]);
    if (status === 200) throw fail(2, `${from.lock.file} names the agent ${lock.agent_id} on ${base}: --agent ${picked} names another. Nothing was written: leave --agent out to deploy onto ${lock.agent_id}, or remove the lock to deploy to another agent there.`);
    say(io, `The agent ${lock.agent_id} that ${from.lock.file} names is not on ${to.base} for this sign-in: it was deleted there, or it is another workspace's. --agent ${picked} picks the agent this deploy is for, and the lock names it after.`);
    lock = undefined;
  }

  // The lock's agent as the target has it now: not there (refused), edited since (refused unless --force), or the same
  // revision with the same package (up to date: nothing sent that writes, unless --params asks for parameters the lock
  // can't vouch for, or --force asks for the package to be applied again, to take what the target decides now, such as
  // a model its gateway has listed since; the apply then keeps the revision when nothing differs). With no lock, the
  // agent --agent names, onto its current revision.
  let onto;
  if (!lock && picked !== undefined && picked !== "new") {
    const { status, value: agent } = await to.call("GET", `/agents/${enc(picked)}`, undefined, [404, 410]);
    if (status !== 200) throw fail(2, `--agent ${picked}: ${to.base} has no such agent${status === 410 ? " (it was deleted)" : ""}. Nothing was sent.`);
    onto = { agent_id: picked, revision: agent.revision };
  } else if (lock) {
    const { status, value: agent } = await to.call("GET", `/agents/${enc(lock.agent_id)}`, undefined, [404, 410]);
    // A target answers another workspace's agent as it answers a deleted one (404, no existence leak), and this CLI
    // cannot tell which login wrote the lock: a deploy never makes another agent on its own. --agent says which.
    if (status !== 200) throw fail(2, `The agent ${lock.agent_id} that ${from.lock.file} names is not on ${to.base} for this sign-in: it was deleted there, or it is another workspace's. Nothing was written: sign in to the workspace that has it, --agent ID deploys onto an agent here, or --agent new makes another (the lock then names it).`);
    else {
      if (agent.revision !== lock.revision_id && !values.force) throw fail(2, `The agent ${lock.agent_id} was edited on ${to.base} since this lock was written; --force to replace it with this package (its current revision is not the one ${from.lock.file} names).`);
      if (agent.revision === lock.revision_id && lock.package_sha256 === sha && parameters === undefined && !values.force) {
        say(io, `This package is up to date on ${to.base}: the agent ${lock.agent_id}, revision ${lock.revision_id}. Nothing was sent.`);
        const code = from.kind === "agent" ? await sourceSchedules(io, from, values) : 0;
        ctx.io.stdout.write(`${JSON.stringify({ status: "up_to_date", target: to.base, agent_id: lock.agent_id, revision_id: lock.revision_id, package_sha256: sha })}\n`);
        return code;
      }
      // Onto the revision read here: one written after this read (an edit, another deploy) makes the apply 412.
      onto = { agent_id: lock.agent_id, revision: agent.revision };
    }
  }

  const { value: imported } = await to.call("POST", "/templates/import", { files: filesBody(files) });
  const template = imported.template;
  const grants = (template.mcp ?? []).flatMap((need) => (need.tools ?? []).map((tool) => tool.tool)).filter((tool) => typeof tool === "string");
  // The plan and the apply both name the package uploaded here (its sha): another upload of the same name in between
  // makes them 412, never applies a package this deploy did not plan.
  const body = { grants, sha: template.sha, ...(parameters ? { parameters } : {}), ...(onto ?? {}) };
  // The workspace is read beside the plan, after the upload, so a deploy refused before it still sends nothing. Its
  // answer waits for the plan's: a read that fails names no workspace (workspaceOf).
  const reading = workspaceOf(to).catch(() => null);
  let planned;
  try {
    ({ value: planned } = await to.call("POST", `/templates/${enc(template.id)}/apply`, { ...body, dry_run: true }));
  } catch (error) {
    if (error instanceof Stopped) await dropUpload(io, to, imported, error.status);
    throw error;
  }
  const plan = planned.plan;
  const workspace = await reading;
  for (const line of planLines(to.base, template, sha, plan, grants, setUpBy(planned), workspace)) say(io, line);
  // An agent this package already made there with these parameters (the plan's twins), which no lock here names (it is
  // gone, or this CLI never wrote it): another would run beside it, its schedules firing twice. --agent says which.
  const twins = !onto && picked !== "new" && Array.isArray(plan.twins) ? plan.twins : [];
  if (twins.length) {
    const many = twins.length > 1;
    throw fail(2, `${many ? `The agents ${twins.join(", ")} on ${to.base} were` : `The agent ${twins[0]} on ${to.base} was`} made from this package with these parameters, and no lock here names ${many ? "one" : "it"}. Nothing was applied: --agent ${many ? "ID (one of them)" : twins[0]} deploys onto it, --agent new makes another.`);
  }
  if (plan.missing_secrets.length || plan.unmatched_mcp.some((need) => need.required)) {
    const setup = typeof planned.setup_url === "string" ? planned.setup_url : typeof plan.setup_url === "string" ? plan.setup_url : undefined;
    say(io, `Not runnable yet on ${to.base}: add what is marked ! there, then deploy again. Nothing was created.${setup ? ` Finish setup: ${setup}` : ""}`);
    io.stdout.write(`${JSON.stringify({ status: "not_runnable", target: to.base, workspace, template: template.id, plan, ...(setup ? { setup_url: setup } : {}) })}\n`);
    return 3;
  }
  if (!(await confirmed(io, values, `Apply this plan to ${to.base}${inWorkspace(workspace)}?`, "Not applied: off a terminal, deploy applies only with --yes (read the plan above first)."))) {
    if (io.stdin.isTTY) say(io, "Not applied.");
    return 2;
  }
  // A folder's deploy onto an agent it knows (its lock's, or --agent's) reads that agent's console page beside the apply:
  // the page is the agent's, whatever revision the apply makes. An agent's deploy reads it after it pauses the source's
  // schedules, and a new agent's once it has an id.
  const page = onto && from.kind === "folder" ? consoleUrlOf(to, onto.agent_id).catch(() => null) : undefined;
  const { value: applied } = await to.call("POST", `/templates/${enc(template.id)}/apply`, body);
  // A trigger the apply could not make yet (a connection or a feed the target lacks; a warning says which) is not in its
  // answer. The lock then names no package, so the next deploy of the same files applies again and makes it once it can.
  // One the target never makes (its plan's skip code not_an_option: a webhook on an API-only install) is no reason to:
  // the plan above said it is skipped, and the same files stay up to date. Where the target says what it set up itself
  // (setUpBy), its word is the one taken: a trigger it made is made, one it did not make is not made yet unless its reason
  // is not_an_option.
  const there = new Set((applied.triggers ?? []).map((one) => one.name));
  const setUp = setUpBy(applied);
  const unmade = plan.triggers
    .filter((one) => {
      if (one.action === "remove") return false;
      const said = setUp.get(one.name);
      if (said) return !said.made && said.reason !== "not_an_option";
      return one.code !== "not_an_option" && !there.has(one.name);
    })
    .map((one) => one.name);
  const written = { target: to.base, agent_id: applied.agent_id, revision_id: applied.revision_id, package_sha256: unmade.length ? null : sha, deployed_at: new Date().toISOString() };
  from.lock.write(written);
  // The install's warning on a trigger (triggers.<i>, the package's i-th: the plan's triggers in order, its removals
  // after them) gives way to the target's word on it: none for one the target made that the install did not, the
  // target's own warning for one it did not make.
  const order = plan.triggers.filter((one) => one.action !== "remove");
  const kindOf = new Map(order.map((one) => [one.name, one.kind]));
  const replaced = (name) => {
    const said = name === undefined ? undefined : setUp.get(name);
    return said !== undefined && (!said.made || !there.has(name));
  };
  const warnings = (applied.warnings ?? []).filter((warning) => {
    const index = /^triggers\.(\d+)(?:\.|$)/.exec(String(warning.field))?.[1];
    return !replaced(index === undefined ? undefined : order[Number(index)]?.name);
  });
  for (const [i, one] of order.entries()) {
    const said = setUp.get(one.name);
    if (said?.made === false) warnings.push({ field: `triggers.${i}`, ...(textOf(said.reason) ? { reason: textOf(said.reason) } : {}), message: unmadeWhy(to.base, one, said) });
  }
  for (const warning of warnings) say(io, `Warning (${warning.field}): ${warning.message}`);
  for (const [name, said] of setUp) if (said.made && !there.has(name) && kindOf.has(name)) say(io, `Trigger ${name} (${kindOf.get(name)}) set up by ${to.base}${said.enabled === false ? ", off" : ""}.`);
  if (unmade.length) say(io, `Not made on ${to.base} yet: ${unmade.join(", ")}. Until they are, the lock names no package, so the next deploy applies again (keeping the revision when nothing else changed).`);
  say(io, `Deployed ${template.name} to ${to.base}${inWorkspace(workspace)}: the agent ${applied.agent_id}, revision ${applied.revision_version} (${applied.agent_change}). Lock: ${from.lock.file}.`);
  // The source's schedules first: a slow console read must not keep them firing beside the new agent's.
  const code = from.kind === "agent" ? await sourceSchedules(io, from, values) : 0;
  const consoleUrl = page && applied.agent_id === onto.agent_id ? await page : await consoleUrlOf(to, applied.agent_id);
  if (consoleUrl) say(io, `Open it: ${consoleUrl}`);
  io.stdout.write(`${JSON.stringify({ status: "deployed", ...written, workspace, console_url: consoleUrl, revision_version: applied.revision_version, agent_change: applied.agent_change, template: template.id, warnings, ...(setUp.size ? { triggers_set_up: [...setUp.values()] } : {}) })}\n`);
  return code;
}

/** The lock a rollback or delete acts on, and the target it names (--to wins). */
async function locked(ctx) {
  const { values, env, cli } = ctx;
  const from = await sourceOf(ctx, cli.fail);
  const lock = from.lock.read();
  if (!lock) throw cli.fail(2, `Nothing deployed here: ${from.lock.file} does not exist.`);
  return { from, lock, to: remote(cli, values, env, ctx.io, targetFor(ctx, from, lock, cli.fail)) };
}

async function rollback(ctx) {
  const { io, cli } = ctx;
  const { from, lock, to } = await locked(ctx);
  // Every page: the current revision and the one before it may be on any of them.
  const revisions = [];
  for (let cursor; ; ) {
    const { value: listed } = await to.call("GET", `/agents/${enc(lock.agent_id)}/revisions${cursor ? `?cursor=${enc(cursor)}` : ""}`);
    revisions.push(...(listed.revisions ?? []));
    if (typeof listed.next_cursor !== "string" || !listed.next_cursor || listed.next_cursor === cursor) break;
    cursor = listed.next_cursor;
  }
  const current = revisions.find((one) => one.current);
  const previous = revisions.filter((one) => current && one.version < current.version).sort((a, b) => b.version - a.version)[0];
  if (!previous) throw cli.fail(2, `The agent ${lock.agent_id} on ${to.base} has no revision before its current one: nothing to roll back to.`);
  await to.call("POST", `/agents/${enc(lock.agent_id)}/current`, { revision: previous.revision });
  // The lock follows the revision now current. Which package that revision was made from is not read anywhere (the
  // agent's `template` is the newest package applied, not the restored one), so the lock names none: the next deploy is
  // never up to date, and its apply keeps this revision when the package and parameters are the ones it holds.
  const written = { ...lock, target: to.base, revision_id: previous.revision, package_sha256: null, deployed_at: new Date().toISOString() };
  from.lock.write(written);
  say(io, `Rolled back: the agent ${lock.agent_id} on ${to.base} runs revision ${previous.version} again (it was on ${current.version}).`);
  io.stdout.write(`${JSON.stringify({ status: "rolled_back", target: to.base, agent_id: lock.agent_id, revision_id: previous.revision, version: previous.version, from_revision_id: current.revision })}\n`);
  return 0;
}

async function remove(ctx) {
  const { io, values } = ctx;
  const { from, lock, to } = await locked(ctx);
  if (!(await confirmed(io, values, `Delete the agent ${lock.agent_id} from ${to.base}, its runs and its learning with it?`, `Not deleted: off a terminal, deploy delete deletes only with --yes.`))) {
    if (io.stdin.isTTY) say(io, "Not deleted.");
    return 2;
  }
  // A 404 (or 410) means gone only when the agent is not there: a server that does not serve the route (an older
  // install, a front door without it) answers 404 too, while the agent is still there and running. Then nothing is
  // deleted and the lock stays.
  const absent = (status) => status === 404 || status === 410;
  const mustBeGone = async (step, after) => {
    const { status } = await to.call("GET", `/agents/${enc(lock.agent_id)}`, undefined, [404, 410]);
    if (!absent(status)) throw ctx.cli.fail(2, `${to.base} did not ${step} ${lock.agent_id}; nothing was deleted${after}. The lock ${from.lock.file} is kept.`);
  };
  // An agent is deleted once archived (which turns its triggers off, so no run starts) and once no run of it is live:
  // each one the DELETE names is cancelled, as the confirmation said, and the DELETE sent again.
  const archived = await to.call("POST", `/agents/${enc(lock.agent_id)}/archive`, undefined, [404, 409, 410]);
  if (absent(archived.status)) await mustBeGone("archive", "");
  for (let round = 1; !absent(archived.status); round++) {
    const last = round === 5;
    const { status, value } = await to.call("DELETE", `/agents/${enc(lock.agent_id)}`, undefined, last ? [404, 410] : [404, 409, 410]);
    if (absent(status)) await mustBeGone("delete", " (it stays archived there)");
    if (status !== 409) break;
    if (value?.error?.code !== "run_not_final") {
      io.stderr.write(`${JSON.stringify(value)}\n`);
      return 1;
    }
    for (const run of Array.isArray(value.error.details?.runs) ? value.error.details.runs : []) {
      await to.call("POST", `/runs/${enc(run)}/cancel`, undefined, [404, 409, 410]);
      say(io, `Cancelled the run ${run}.`);
    }
    await new Promise((done) => setTimeout(done, 200 * round));
  }
  from.lock.remove();
  say(io, `Deleted the agent ${lock.agent_id} from ${to.base}, and the lock ${from.lock.file}.`);
  io.stdout.write(`${JSON.stringify({ status: "deleted", target: to.base, agent_id: lock.agent_id })}\n`);
  return 0;
}

/** Each entry's `run`, its stop (a refusal already said) its exit code. */
const ending = (work) => async (ctx) => {
  // What the command holds (its source's hold: sourceOf), let go of however it ends.
  const releases = [];
  try {
    return await work({ ...ctx, releases });
  } catch (error) {
    if (error instanceof Stopped) return error.code;
    throw error;
  } finally {
    for (const release of releases) release();
  }
};

const SOURCE = ["SOURCE", "a package folder (default: the current one), or an agent id of this install (its export)"];
const TO = ["--to URL", "where: cloud (the hosted AgentRun; AGENTRUN_CLOUD_URL overrides its address), or an AgentRun's address; left out after the first deploy, the lock's target (a folder's, only where this CLI deployed it, or cloud); left out on a folder's first, the server agentrun login signed this CLI in to"];
const TOKEN = "The target's token: AGENTRUN_API_KEY, else api_key in the CLI config for that address. An install agent's own install is --base-url, else as every command finds it.";

export const DEPLOY = {
  command: ["deploy"],
  pathParams: ["source"],
  argsOptional: true,
  summary: "Deploy an agent's package to another AgentRun: upload, plan, apply, lock (deploy rollback, deploy delete)",
  route: ["POST /templates/import", "POST /templates/{template}/apply"],
  help: [
    SOURCE,
    TO,
    ["--yes", "apply without asking (needed off a terminal)"],
    ["--force", "replace an agent edited on the target since the last deploy; apply an up-to-date package again"],
    ["--params FILE", "the package's parameters, a JSON object"],
    ["--pause-source", "an install agent: turn its schedules off on this install once deployed (else they fire in both places); exits 1, once deployed, when it could not turn every one off"],
    ["--agent ID|new", "with no lock for the target: deploy onto its agent ID, or make another agent (new), where it has one this package made with these parameters; with a lock, only the lock's agent while this sign-in can read it there (one it can't, any)"],
    ["", TOKEN],
    ["", "Exit codes: 0 deployed or up to date, 2 refused (bad input, edited on the target, the lock's agent not on the target for this sign-in, an agent there this package made that no lock names, not confirmed), 3 not runnable yet there (nothing made), 1 the target refused or was not reached, or deployed but --pause-source left a schedule on."],
  ],
  options: { to: { type: "string" }, yes: { type: "boolean" }, force: { type: "boolean" }, params: { type: "string" }, "pause-source": { type: "boolean" }, agent: { type: "string" } },
  run: ending(deploy),
};

export const DEPLOY_ROLLBACK = {
  command: ["deploy", "rollback"],
  pathParams: ["source"],
  argsOptional: true,
  summary: "Make the deployed agent's previous revision current on its target, and the lock follow",
  route: ["GET /agents/{agent_id}/revisions", "POST /agents/{agent_id}/current"],
  help: [SOURCE, ["--to URL", "the target, in place of the lock's"], ["", TOKEN]],
  options: { to: { type: "string" } },
  run: ending(rollback),
};

export const DEPLOY_DELETE = {
  command: ["deploy", "delete"],
  pathParams: ["source"],
  argsOptional: true,
  summary: "Delete the deployed agent from its target (archived first), and the lock here",
  route: ["POST /agents/{agent_id}/archive", "DELETE /agents/{agent_id}"],
  help: [SOURCE, ["--to URL", "the target, in place of the lock's"], ["--yes", "delete without asking (needed off a terminal)"], ["", TOKEN]],
  options: { to: { type: "string" }, yes: { type: "boolean" } },
  run: ending(remove),
};
