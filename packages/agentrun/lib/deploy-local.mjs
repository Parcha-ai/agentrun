// A local setup uses the source snapshot protocol for instructions, skills and tool policy. Application code
// stays in its Git provider; Move runs the selected agent setup in the console. The private journal pins destination, source and retries. Package deploy remains a separate export format.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { refusalExit } from "./login.mjs";
import { toUrl } from "./target.mjs";

const CAPABILITIES = Object.freeze({ native_execution: false, history_import: false, config_sync: true });
const RUNTIMES = ["claude-code", "codex", "pi", "opencode", "goose", "cursor", "antigravity"];
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_BODY = 128 * 1024 * 1024;
const NATIVE_EXCLUSIONS = ["apps", "plugins", "image_generation", "cloud_skills", "goals", "web_search", "planning", "task_tracking", "subagents", "remote_tasks", "remote_files", "code_analysis", "browser", "context_management", "artifact_publish"];
// Only these fixed exporter explanations may reach output; arbitrary exception text and codes stay private.
const CAPTURE_DETAILS = new Map([
  ["limit", new Set([
    "The source snapshot exceeded its time limit.", "A source file exceeds the per-file byte limit.",
    "Source reads exceed the total byte limit.", "The source snapshot contains too many paths.",
    "A source directory exceeds the file limit.", "The skill closure contains too many links.",
    "Source credential checks exceed the snapshot byte limit.",
  ])],
  ["source_changed", new Set([
    "Source content changed during export; retry from fresh discovery.",
    "Source paths changed during export; retry from fresh discovery.", "A source file changed while it was read.",
    "A source path changed while it was read.", "Native policy changed during export.",
    "Source account metadata changed during export.", "Source account metadata changed during policy inspection.",
    "A selected skill link changed during capture.", "Configuration changed after discovery; discover the selected target again.",
  ])],
  ["source_unavailable", new Set()], ["unsupported_platform", new Set()],
]);
const within = (path, root) => path === root || path.startsWith(root + sep);
const setupSnapshot = snapshot => snapshot?.scope === "setup" && snapshot.project?.git === null && Array.isArray(snapshot.entries)
  && snapshot.entries.every(entry => entry.role !== "project" && entry.path !== "project" && !entry.path?.startsWith("project/"));
const identity = (target) => Object.fromEntries(["runtime", "machine_id", "project", "selector"].map(key => [key, target[key]]));
const canonical = (value) => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const hash = (value) => createHash("sha256").update(canonical(value)).digest("hex");
// Source skill IDs hash the canonical directory supplied by the custody-checked exporter, not a display name.
const skillId = source => createHash("sha256").update(source).digest("hex");
const exclusionSelection = snapshot => canonical((snapshot.exclusions ?? []).map(({ kind, name }) => [kind, name]).sort());
const say = (io, text) => io.stderr.write(`${text}\n`);
const print = (io, value) => io.stdout.write(`${JSON.stringify(value)}\n`);
const enc = encodeURIComponent;

function secrets() {
  const values = new Set();
  return {
    add(value) { if (typeof value === "string" && value) for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]) values.add(form); },
    cut(text) { return [...values].sort((a,b) => b.length-a.length).reduce((s, secret) => s.split(secret).join("[hidden]"), String(text)); },
  };
}

/** Redirects never carry enrollment or connector credentials to another destination. Response bodies are bounded;
 * refusals show only their error message, with every credential held by this operation removed. */
function transport(ctx, target, fetcher = fetch) {
  const scrub = secrets(); scrub.add(target.token);
  const tokenOK = value => typeof value === "string" && value.length > 0 && value.length <= 8192 && !/[\x00-\x20\x7f-\uffff]/.test(value);
  const call = async (method, path, body, token = target.token, { readbackOnly = false } = {}) => {
    if (!tokenOK(token)) throw ctx.cli.fail(4, "The destination returned an unusable connection credential.");
    scrub.add(token);
    let response, raw = "";
    try {
      response = await fetcher(`${target.base}${path}`, { method, redirect: "error", signal: AbortSignal.timeout(60_000),
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (Number(response.headers.get("content-length")) > MAX_BODY) throw new Error("response_too_large");
      if (response.body) {
        const reader = response.body.getReader(); let size = 0; const chunks = [];
        try { for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > MAX_BODY) throw new Error("response_too_large"); chunks.push(next.value); } }
        finally { await reader.cancel().catch(() => {}); }
        raw = Buffer.concat(chunks).toString("utf8");
      }
    } catch (error) {
      throw Object.assign(ctx.cli.fail(1, readbackOnly
        ? "The destination did not confirm the native exclusion change. Read its source status before any further action."
        : `The destination did not confirm ${method} ${path} (${error?.cause?.code ?? error?.name ?? "network_error"}). Retry the same command; its pending request is retained.`), { outcomeUnknown: true });
    }
    let value;
    try { value = raw ? JSON.parse(raw) : undefined; } catch { /* reported below, never echo a response */ }
    if (!response.ok) {
      const problem = value?.error ?? value?.detail;
      const code = typeof problem?.code === "string" && /^[a-z_]+$/.test(problem.code) ? problem.code : "request_refused";
      const message = typeof problem?.message === "string" ? scrub.cut(problem.message).slice(0, 4000) : "The destination refused this operation.";
      const auth = response.status === 401 || response.status === 403 ? token === target.token
        ? " Sign in to the selected destination workspace with permission to manage this connection before retrying."
        : " The saved connection was rejected. Review whether it was revoked or replaced in AgentRun Console before reauthorizing it; retrying does not replace this connection. Its journal and pending snapshot were preserved."
        : "";
      throw Object.assign(ctx.cli.fail(response.status === 409 && code === "agent_not_runnable" ? 3 : refusalExit(response.status), `${code}: ${message}${auth}`), { outcomeUnknown: response.status >= 500, status: response.status });
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Object.assign(ctx.cli.fail(1, `The destination did not return a JSON object for ${method} ${path}.`), { outcomeUnknown: true });
    return value;
  };
  return { call, scrub, tokenOK };
}

/** A capability check precedes filesystem discovery/export. Older destinations fail here without a new connection. */
async function supported(ctx, target, runtime, fetcher) {
  const result = await transport(ctx, target, fetcher).call("GET", "/capabilities");
  const feature = result.source_deployment;
  if (!feature || !Number.isSafeInteger(feature.version) || feature.version < 1 || !Array.isArray(feature.runtimes)
      || (runtime && !feature.runtimes.includes(runtime)) || !Array.isArray(feature.scopes) || !feature.scopes.includes("setup")) {
    throw ctx.cli.fail(5, "This destination does not offer agent-only setup deployment. Update or enable setup-scope source deployment there; no local setup was exported.");
  }
  const nativeExclusions = ctx.values.connected !== undefined
    ? (Array.isArray(feature.destination_native_exclusions) ? feature.destination_native_exclusions : [])
    : Array.isArray(feature.native_exclusions) ? feature.native_exclusions : ["apps", "plugins", "image_generation", "cloud_skills", "goals", "web_search"];
  if ((ctx.values["exclude-native"] ?? []).some(name => !nativeExclusions.includes(name)))
    throw ctx.cli.fail(5, "This destination does not support one of the reviewed native capability exclusions for this operation. Update its source-deployment capability before retrying; nothing was changed or exported.");
  const workspace = feature.workspace_id ?? null;
  if (workspace !== null && (typeof workspace !== "string" || !/^(user|team):[^\s\x00-\x1f]{1,256}$/.test(workspace)))
    throw ctx.cli.fail(5, "The destination did not identify its authenticated workspace.");
  if (ctx.values.workspace !== undefined && ctx.values.workspace !== workspace)
    throw ctx.cli.fail(4, "The signed-in destination workspace does not match --workspace. Sign in to the selected workspace before retrying; nothing was exported.");
  return { ...target, workspace };
}

function selected(ctx) {
  const { values, args, cli } = ctx;
  if (!RUNTIMES.includes(values.from)) throw cli.fail(2, `--from must be one of ${RUNTIMES.join(", ")}.`);
  if (values["source-agent"] && (!["claude-code", "opencode"].includes(values.from) || values.profile)) throw cli.fail(2, "--source-agent selects a Claude Code or OpenCode agent; choose it without --profile.");
  if (values.profile && values.from !== "codex") throw cli.fail(2, "--profile selects a Codex profile.");
  for (const option of ["force", "params", "pause-source", "agent", "connected"]) if (values[option] !== undefined) throw cli.fail(2, `--${option} does not apply with --from.`);
  const selector = values["source-agent"] ? { kind: "agent", name: values["source-agent"] } : values.profile ? { kind: "profile", name: values.profile } : { kind: "project" };
  if (selector.name && (!/^[\w.@+\/-]{1,160}$/.test(selector.name) || selector.name.split("/").some(part => !part || part === "." || part === "..") || values.from !== "opencode" && selector.name.includes("/"))) throw cli.fail(2, "Select an agent/profile using its discovered name.");
  const excludeTools = [...new Set(values["exclude-tool"] ?? [])], excludeNative = [...new Set(values["exclude-native"] ?? [])], excludeSkills = [...new Set(values["exclude-skill"] ?? [])];
  if (excludeSkills.some(id => typeof id !== "string" || !DIGEST.test(id))) throw cli.fail(2, "--exclude-skill requires a full lowercase skill ID from the dry-run's skill_selections; names and shortened IDs are ambiguous.");
  if (excludeTools.some(name => typeof name !== "string" || !name || name.length > 160 || /[\x00-\x1f\x7f]/.test(name))
    || excludeNative.some(name => !NATIVE_EXCLUSIONS.includes(name)))
    throw cli.fail(2, "Name each excluded tool explicitly; --exclude-native selects a supported native capability category.");
  return { project: resolve(args[0] ?? "."), runtime: values.from, selector, ...(excludeTools.length ? { excludeTools } : {}), ...(excludeNative.length ? { excludeNative } : {}), ...(excludeSkills.length ? { excludeSkills } : {}) };
}
function targetOf(ctx) {
  const { values, env, cli } = ctx;
  const target = cli.targetOf(values.to === undefined ? values : { ...values, "base-url": cli.baseOf(toUrl(values.to, env), "--to") }, env);
  const url = new URL(target.base);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw cli.fail(2, "A remote deployment destination must use HTTPS.");
  return target;
}
async function confirmation(ctx, message) {
  if (ctx.values.yes) return true;
  if (!ctx.io.stdin.isTTY) { say(ctx.io, "Review this setup, then repeat with --yes to send it to the selected destination."); return false; }
  const prompt = createInterface({ input: ctx.io.stdin, output: ctx.io.stderr });
  try { return /^y(es)?$/i.test((await prompt.question(`${message} [y/N] `)).trim()); }
  finally { prompt.close(); }
}

function privateDirectory(path, cli) {
  // The parent may be a conventional 0755 config folder. Links in any component are refused before mkdir can follow
  // one. The directory that holds credentials is owned by this user and accessible to nobody else.
  let at = resolve(path); const missing = [];
  while (!existsSync(at)) { missing.unshift(at); if (dirname(at) === at) break; at = dirname(at); }
  for (let part = at; ; part = dirname(part)) {
    const entry = lstatSync(part);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw cli.fail(2, "The deployment journal path contains a link or a non-directory.");
    if (dirname(part) === part) break;
  }
  for (const dir of missing) mkdirSync(dir, { mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077)) throw cli.fail(2, "The deployment journal directory must be private and owned by this user.");
}
function atomic(file, value) {
  const temp = join(dirname(file), `.write-${randomUUID()}`);
  let fd;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify(value) + "\n"); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, file);
    const dir = openSync(dirname(file), constants.O_RDONLY); try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally { if (fd !== undefined) closeSync(fd); rmSync(temp, { force: true }); }
}
const journalRoot = ctx => join(ctx.env.XDG_CONFIG_HOME || join(ctx.env.HOME || homedir(), ".config"), "agentrun", "deployments");
function realLocation(path) {
  const rest = []; let existing = resolve(path);
  while (!existsSync(existing) && dirname(existing) !== existing) { rest.unshift(basename(existing)); existing = dirname(existing); }
  return join(realpathSync(existing), ...rest);
}
function outsideProject(ctx, project) {
  if (within(realLocation(journalRoot(ctx)), realLocation(project))) throw ctx.cli.fail(2, "The private deployment journal would be inside the exported project. Select a project below your home or use XDG_CONFIG_HOME outside it.");
}
function journal(ctx, source, base, workspace = null) {
  const root = journalRoot(ctx);
  const dir = join(root, hash({ base, workspace, source }));
  outsideProject(ctx, source.project);
  privateDirectory(dir, ctx.cli);
  const file = join(dir, "state.json"), pending = join(dir, "pending.json"), lock = join(dir, "held");
  const read = (path, limit = MAX_BODY) => {
    if (!existsSync(path)) return undefined;
    if (lstatSync(path).size > limit) throw ctx.cli.fail(2, "The private deployment journal exceeds its size limit.");
    const raw = ctx.cli.privateFile(path);
    try { return JSON.parse(raw); } catch { throw ctx.cli.fail(2, "The private deployment journal is invalid; it was preserved."); }
  };
  const ownerFile = `${hostname()}-${process.pid}-${randomUUID()}.json`;
  const candidate = join(dir, `.hold-${randomUUID()}`);
  mkdirSync(candidate, { mode: 0o700 });
  let acquired = false;
  try {
    writeFileSync(join(candidate, ownerFile), JSON.stringify({ pid: process.pid, host: hostname() }), { flag: "wx", mode: 0o600 });
    for (let retry = 0; retry < 3; retry++) {
      // Publish ownership together with the directory. A competing nonempty holder cannot be replaced, even if
      // this process paused before publication and a legacy empty lock was recovered in the meantime.
      try { renameSync(candidate, lock); acquired = true; break; }
      catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        let info;
        try { info = lstatSync(lock); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
        if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid())) throw ctx.cli.fail(2, "The deployment lock is not a private directory.");
        const entries = readdirSync(lock);
        if (!entries.length && Date.now() - info.mtimeMs > 60_000) {
          // An interrupted mkdir may leave no owner marker. Only remove an old, still-empty directory;
          // a writer that has since installed its marker wins because rmdir refuses a nonempty directory.
          try { rmdirSync(lock); } catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
          continue;
        }
        const held = entries.length === 1 ? read(join(lock, entries[0]), 4096) : undefined;
        if (held?.host !== hostname() || !Number.isSafeInteger(held.pid) || held.pid <= 0 || ctx.cli.alive(held.pid)) throw ctx.cli.fail(2, "Another deployment holds this setup's journal. Retry after it finishes; the journal was preserved.");
        try {
          // A stale holder's unique filename can never name a new process's holder. Only the process that removed
          // that exact file removes the empty directory; a competing recovery sees ENOENT and retries.
          rmSync(join(lock, entries[0])); rmdirSync(lock);
        } catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
      }
    }
  } finally {
    if (!acquired) rmSync(candidate, { recursive: true, force: true });
  }
  if (!acquired) throw ctx.cli.fail(2, "This setup's deployment journal is busy; retry after the other command finishes.");
  let state;
  const close = () => {
    rmSync(join(lock, ownerFile));
    // A successor may publish its populated directory after this owner's marker was removed.
    try { rmdirSync(lock); } catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
  };
  try {
    state = read(file, 1024 * 1024);
    if (state && state.scope !== "setup") throw ctx.cli.fail(2, "This connection has a legacy whole-project journal. Its identity and pending bytes were preserved. Review an explicit agent-only migration before retrying; this command cannot replay or replace that upload.");
    if (state && (state.version !== 1 || state.base !== base || state.workspace !== workspace || canonical(state.source) !== canonical(source)
      || !ID.test(state.installation_id) || !ID.test(state.operation_id) || !ID.test(state.target_id))) throw ctx.cli.fail(2, "The deployment journal does not match this source and destination; it was preserved.");
    if (!state) { state = { version: 1, scope: "setup", base, workspace, source, installation_id: randomUUID(), operation_id: randomUUID(), target_id: randomUUID() }; atomic(file, state); }
    return { state, close, save: () => atomic(file, state), pending: () => read(pending), queue: value => {
      if (Buffer.byteLength(JSON.stringify(value)) > MAX_BODY) throw ctx.cli.fail(2, "The complete setup exceeds the upload limit; nothing was truncated.");
      atomic(pending, value);
    }, clear: () => rmSync(pending, { force: true }) };
  } catch (error) { close(); throw error; }
}

function savedConnector(ctx, agentId, connection, target, wire) {
  const root = journalRoot(ctx);
  if (!existsSync(root)) return undefined;
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || (rootInfo.mode & 0o077) || (process.getuid && rootInfo.uid !== process.getuid()))
    throw ctx.cli.fail(2, "The deployment journal directory must be private and owned by this user.");
  const matches = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name), file = join(dir, "state.json");
    let dirInfo, fileInfo;
    try { dirInfo = lstatSync(dir); fileInfo = lstatSync(file); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || (dirInfo.mode & 0o077) || (process.getuid && dirInfo.uid !== process.getuid()))
      continue;
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size > 1024 * 1024 || (fileInfo.mode & 0o077) || (process.getuid && fileInfo.uid !== process.getuid()))
      continue;
    let state;
    try { state = JSON.parse(ctx.cli.privateFile(file)); } catch { continue; }
    if (state?.version === 1 && state.scope === "setup" && state.base === target.base && state.workspace === (target.workspace ?? null)
        && state.agent_id === agentId && state.connector_id === connection.connector_id
        && state.target_id === connection.target_id && wire.tokenOK(state.credential)) matches.push(state.credential);
  }
  if (matches.length > 1) throw ctx.cli.fail(2, "More than one private deployment journal owns this connected agent. Review the saved connections before retrying.");
  return matches[0];
}

const counts = (snapshot) => ({ files: snapshot.entries.filter(item => item.type === "file").length,
  bytes: snapshot.entries.reduce((n, item) => n + item.bytes, 0), skills: snapshot.skills.length, tools: snapshot.configuration.tools.length });
function setupLink(value) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return undefined;
    return url.href;
  } catch { return undefined; }
}
function blocked(ctx, target, status, agentId, scrub, summary = {}) {
  const exclusions = JSON.parse(scrub.cut(JSON.stringify(status.exclusions ?? summary.exclusions ?? [])));
  const blockers = (status.blockers ?? []).map(item => ({ code: item.code, message: scrub.cut(item.message),
    ...(typeof item.path === "string" ? { path: scrub.cut(item.path) } : {}) }));
  for (const blocker of blockers) say(ctx.io, `${blocker.code}${blocker.path ? ` (${JSON.stringify(blocker.path)})` : ""}: ${blocker.message}`);
  const connections = status.tool_connections ? JSON.parse(scrub.cut(JSON.stringify(status.tool_connections))) : undefined;
  for (const item of connections ?? []) {
    const label = item.ready ? "Ready" : item.reason === "needs_binding" ? "Choose an account" : item.reason === "needs_connection" || item.reason === "needs_sign_in" ? "Needs sign-in" : "Needs setup";
    say(ctx.io, `${JSON.stringify(item.name)}: ${label}.`);
  }
  const repository = status.repository ? JSON.parse(scrub.cut(JSON.stringify(status.repository))) : undefined;
  if (repository) say(ctx.io, `Optional GitHub repository: ${repository.state === "ready" ? "Ready" : "Needs setup"}.`);
  const destinationNativeExclusions = status.tool_selection?.native_exclusions ?? [];
  const setup = setupLink(status.setup_url);
  const credential = status.harness_credential;
  const needsNativeAccess = blockers.some(item => item.code === "source_harness_credential_unavailable")
    || ["cursor", "antigravity"].includes(credential?.runtime) && (credential.state !== "configured" || credential.reason
      || credential.runtime === "antigravity" && credential.verification?.state !== "passed");
  if (agentId && status.moved !== true && DIGEST.test(status.snapshot)) say(ctx.io, "Your uploaded setup is retained as an agent draft.");
  if (setup) say(ctx.io, needsNativeAccess
    ? `Open this agent's settings, then select Model, harness & compute: ${scrub.cut(setup)}`
    : `Open this agent's Tools settings: ${scrub.cut(setup)}`);
  if (agentId && needsNativeAccess) say(ctx.io, status.moved === true
    ? "Review the authorized account in Model, harness & compute and any missing connections in Tools. Manage separately billed native accounts once in the selected workspace Settings → Connections, then explicitly authorize this agent; never enter a key in chat. The CLI command below checks and resumes the same agent; your upload and selection are retained."
    : "Authorize this agent to use an account from the selected workspace Settings → Connections, resolve missing Tools connections, then choose Finish setup. Model, harness & compute links to the authorized account; never enter a key in chat. You can also resume the same agent with the CLI command below; your upload and selection are retained.");
  else if (agentId) say(ctx.io, status.moved === true
    ? "Review the missing-connection badges in this agent's Tools settings. The CLI command below checks and resumes the same agent; your upload and selection are retained."
    : "Resolve the missing-connection badges in this agent's Tools settings, then choose Finish setup. It becomes Ready after activation. You can also resume the same agent with the CLI command below; your upload and selection are retained.");
  const resume = agentId ? { command: "deploy", args: ["--connected", agentId, "--to", target.base,
    ...(target.workspace ? ["--workspace", target.workspace] : [])], ...(exclusions.length ? { exclusions } : {}) } : undefined;
  print(ctx.io, { ...summary, ...(status.scope ? { scope: status.scope } : {}), status: "needs_attention", target: target.base, ...(agentId ? { agent_id: agentId } : {}), state: status.state, blockers,
    exclusions, ...(destinationNativeExclusions.length ? { destination_native_exclusions: destinationNativeExclusions } : {}),
    ...(repository ? { repository } : {}), ...(connections ? { tool_connections: connections } : {}), ...(setup ? { setup_url: scrub.cut(setup) } : {}), ...(resume ? { resume } : {}) });
  return 3;
}

/** The protocol boundary takes an already exported and approved source. Network requests are replaceable for the
 * transport conformance tests; production uses fetch. Credentials and source bytes remain in private files only. */
export async function deployCapturedSetup(ctx, captured, target, { fetch: fetcher, connectOnly = false, now = Date.now } = {}) {
  const wire = transport(ctx, target, fetcher), source = identity(captured.target), snapshot = captured.snapshot;
  if (!snapshot || !DIGEST.test(snapshot.digest) || canonical(snapshot.source) !== canonical(source)) throw ctx.cli.fail(2, "The exporter did not return a snapshot of the selected source.");
  if (!setupSnapshot(snapshot))
    throw ctx.cli.fail(2, "This deployment requires an agent-only setup snapshot. Application files and Git history must stay in the repository connection; nothing was uploaded.");
  const exclusions = snapshot.exclusions ?? [];
  const requestedExclusions = [...exclusions];
  // An unknown ID has no source receipt, but a recapture must not silently drop the person's unresolved choice.
  for (const kind of ["tool", "native", "skill"]) for (const name of ctx.values[`exclude-${kind}`] ?? [])
    if (!requestedExclusions.some(item => item.kind === kind && item.name === name)) {
      if (snapshot.complete) throw ctx.cli.fail(2, "The exporter did not confirm every requested exclusion. Update the matching CLI and exporter, then review a new dry-run; nothing was uploaded.");
      requestedExclusions.push({ kind, name });
    }
  const summary = JSON.parse(wire.scrub.cut(JSON.stringify({ scope: "setup", application_repository: "not_uploaded", git_history: "not_uploaded", target: target.base, workspace_id: target.workspace ?? null, runtime: source.runtime, selector: source.selector, snapshot: snapshot.digest, ...counts(snapshot),
    exclusions, skill_selections: snapshot.skills.map(skill => ({ id: skillId(skill.source), name: skill.name, source: skill.source })),
    source_resume: { command: "deploy", args: [source.project, "--from", source.runtime,
      ...(source.selector.kind === "agent" ? ["--source-agent", source.selector.name] : source.selector.kind === "profile" ? ["--profile", source.selector.name] : []),
      "--to", target.base, ...(target.workspace ? ["--workspace", target.workspace] : []),
      ...requestedExclusions.flatMap(item => [`--exclude-${item.kind}`, item.name]),
      ...(ctx.values.name ? ["--name", ctx.values.name] : []),
      ...(ctx.values["tool-connection"] ?? []).flatMap(value => ["--tool-connection", value])] } })));
  for (const item of summary.exclusions) say(ctx.io, `Excluded ${item.kind}: ${JSON.stringify(item.name)}${item.kind === "skill" ? ` (${JSON.stringify(item.source)})` : ""}. This capability will not be available in the deployed setup.`);
  if (!snapshot.complete || snapshot.blockers.length) return blocked(ctx, target, snapshot, undefined, wire.scrub, summary);
  say(ctx.io, `Selected ${source.runtime}${source.selector.name ? ` ${source.selector.name}` : " project"}: ${summary.files} files, ${summary.skills} skills, ${summary.tools} tool connections. Destination: ${target.base}.`);
  say(ctx.io, "The upload contains agent instructions, skill assets and supported settings. Application files and Git history stay in the repository connection. Source credentials stay local; model and tool access must be configured at the destination.");
  if (source.runtime === "cursor" || source.runtime === "antigravity") {
    const harness = source.runtime === "cursor" ? "Cursor" : "Antigravity";
    const key = source.runtime === "cursor" ? "Cursor API key" : "Antigravity-compatible Gemini API key";
    say(ctx.io, `Keeping ${harness}'s native harness and selected model requires a separately billed native provider account (${key}). Cloud preconfigures its compatible model gateway; this native harness uses its provider account. On Cloud, connect the account once in the selected workspace Settings → Connections, then explicitly authorize this agent. Reuse an existing authorized account without key re-entry. The provider bills model usage separately; AgentRun bills its own services. Never send a key in chat.`);
  }
  if (ctx.values["dry-run"]) { print(ctx.io, { status: "preview", ...summary }); return 0; }
  if (!await confirmation(ctx, `${connectOnly ? "Connect and copy" : "Deploy"} this setup into AgentRun Console?`)) return 2;
  const held = journal(ctx, source, target.base, target.workspace), state = held.state;
  try {
    let pending = held.pending();
    if (pending && (!setupSnapshot(pending.snapshot) || canonical(pending.snapshot?.source) !== canonical(source) || !Number.isSafeInteger(pending.sequence)
      || pending.sequence < 0 || !DIGEST.test(pending.snapshot?.digest))) throw ctx.cli.fail(2, "The pending upload is not a valid agent-only snapshot of this source. Its bytes and connection identity were preserved; review an explicit migration before retrying.");
    if (pending && exclusionSelection(pending.snapshot) !== exclusionSelection(snapshot)) throw ctx.cli.fail(2, "The pending upload has different exclusions. Its bytes and connection identity were preserved, and nothing was sent. Resolve that upload using its original exclusions before reviewing a changed selection.");
    for (const key of ["enrollment_token", "credential"]) if (state[key]) wire.scrub.add(state[key]);
    const expiry = (value, kind) => {
      if (typeof value !== "string" || value.length > 40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))
        throw ctx.cli.fail(2, `The ${kind} credential has no valid expiration. Update the destination and review this connection in AgentRun Console; its journal was preserved.`);
      return Date.parse(value);
    };
    if (state.connector_id && (!ID.test(state.connector_id) || !wire.tokenOK(state.credential))) throw ctx.cli.fail(2, "The saved source connection is invalid; it was preserved.");
    const expired = state.connector_id && expiry(state.credential_expires_at, "saved connection") <= now();
    if (!state.connector_id || expired || state.enrollment_token) {
      if (!state.enrollment_token || expiry(state.enrollment_expires_at, "saved enrollment") <= now()) {
        const enrolled = await wire.call("POST", "/connectors/enrollment", { label: "AgentRun CLI deployment", capabilities: CAPABILITIES,
          ...(state.connector_id ? { connector_id: state.connector_id } : {}) });
        if (!wire.tokenOK(enrolled.enrollment_token)) throw ctx.cli.fail(1, "The destination did not return a usable enrollment credential.");
        if (expiry(enrolled.expires_at, "returned enrollment") <= now()) throw ctx.cli.fail(4, "The destination returned an expired enrollment. Check the destination clock before retrying; its journal was preserved.");
        state.enrollment_token = enrolled.enrollment_token; state.enrollment_expires_at = enrolled.expires_at;
        state.operation_id = randomUUID(); wire.scrub.add(state.enrollment_token); held.save();
      }
      const result = await wire.call("POST", "/connectors", { installation_id: state.installation_id, operation_id: state.operation_id,
        label: "AgentRun CLI deployment", capabilities: CAPABILITIES }, state.enrollment_token);
      if (!ID.test(result.connector?.id) || !wire.tokenOK(result.credential) || Object.entries(CAPABILITIES).some(([key, value]) => result.connector.capabilities?.[key] !== value)) throw ctx.cli.fail(1, "The destination did not confirm a setup-only connection.");
      if (state.connector_id && state.connector_id !== result.connector.id) throw ctx.cli.fail(2, "The destination returned a different connection during renewal. The original connection and pending snapshot were preserved.");
      if (expiry(result.credential_expires_at, "returned connection") <= now()) throw ctx.cli.fail(4, "The destination returned an expired connection. Check the destination clock before retrying; its journal was preserved.");
      state.connector_id = result.connector.id; state.credential = result.credential; wire.scrub.add(state.credential);
      state.credential_expires_at = result.credential_expires_at;
      delete state.enrollment_token; delete state.enrollment_expires_at; held.save();
    }
    if (!ID.test(state.connector_id) || !wire.tokenOK(state.credential)) throw ctx.cli.fail(2, "The saved source connection is invalid; it was preserved.");
    const route = `/connectors/${enc(state.connector_id)}`;
    if (!state.agent_id) {
      const imported = await wire.call("POST", `${route}/import`, { deployment: true, target_id: state.target_id,
        target: { ...captured.target, sync_only: true, capabilities: { ...captured.target.capabilities, launch: false } }, name: ctx.values.name || source.selector.name || basename(source.project) }, state.credential);
      if (!ID.test(imported.agent_id)) throw ctx.cli.fail(1, "The destination did not confirm the connected agent's identity.");
      state.agent_id = imported.agent_id; held.save();
    }
    if (!ID.test(state.agent_id)) throw ctx.cli.fail(2, "The saved agent identity is invalid; its journal was preserved.");
    const syncPath = `${route}/targets/${enc(state.target_id)}/sync`;
    let grant = await wire.call("POST", `${syncPath}/grant`, {}, state.credential);
    const grantOK = (one) => one.agent_id === state.agent_id && canonical(one.source) === canonical(source) && typeof one.enabled === "boolean"
      && typeof one.generation === "string" && one.generation.length > 0 && Number.isSafeInteger(one.sequence) && one.sequence >= -1;
    if (!grantOK(grant)) throw ctx.cli.fail(1, "The destination did not confirm this exact source's setup grant.");
    if (!grant.enabled) return blocked(ctx, target, { state: "paused", blockers: [{ code: "sync_paused", message: "Source sync is paused in the console. Resume it there before finishing setup." }] }, undefined, wire.scrub, { ...summary, agent_id: state.agent_id });
    // Pausing and resuming source sync creates a new grant generation. The confirmed grant above still owns this agent
    // and exact source, so replace the stale request atomically with the snapshot this command just captured and the
    // person confirmed. No request from the old grant is replayed.
    if (pending && pending.generation !== grant.generation) {
      if (grant.sequence >= Number.MAX_SAFE_INTEGER - 1) throw ctx.cli.fail(2, "The source sequence is exhausted; its journal was preserved.");
      pending = { generation: grant.generation, sequence: grant.sequence + 1, snapshot }; held.queue(pending);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!pending && grant.snapshot === snapshot.digest && grant.attempt?.digest === snapshot.digest) break;
      if (!pending) {
        if (grant.sequence >= Number.MAX_SAFE_INTEGER - 1) throw ctx.cli.fail(2, "The source sequence is exhausted; its journal was preserved.");
        pending = { generation: grant.generation, sequence: grant.sequence + 1, snapshot }; held.queue(pending);
      }
      const accepted = await wire.call("POST", syncPath, pending, state.credential);
      if (!grantOK(accepted) || accepted.generation !== pending.generation || accepted.sequence !== pending.sequence
          || accepted.snapshot !== pending.snapshot.digest || accepted.attempt?.digest !== pending.snapshot.digest) throw ctx.cli.fail(1, "The destination did not acknowledge the exact complete snapshot. Its pending bytes were retained.");
      grant = accepted; state.snapshot = accepted.snapshot; held.save(); held.clear(); pending = undefined;
    }
    if (grant.snapshot !== snapshot.digest) throw ctx.cli.fail(1, "The destination has not accepted the selected snapshot; retry the same command.");
    return finish(ctx, state.agent_id, target, wire, { connectOnly, digest: snapshot.digest, summary });
  } finally { held.close(); }
}

function connectionChoices(ctx) {
  const choices = new Map();
  for (const value of ctx.values["tool-connection"] ?? []) {
    const index = typeof value === "string" ? value.indexOf("=") : -1;
    const name = index < 0 ? "" : value.slice(0, index), connection = index < 0 ? "" : value.slice(index + 1);
    if (!name || name.length > 160 || /[\x00-\x1f\x7f]/.test(name) || !/^[A-Za-z0-9_.:-]{1,200}$/.test(connection) || choices.has(name))
      throw ctx.cli.fail(2, "Use --tool-connection NAME=CONNECTION_ID once for each reviewed source tool.");
    choices.set(name, connection);
  }
  return choices;
}

function requireSetupScope(ctx, status) {
  if (status.snapshot && status.scope !== "setup") throw ctx.cli.fail(2, "This connected agent has a legacy or unverified whole-project snapshot. Review an explicit agent-only migration before deployment; its existing identity and upload were preserved.");
}

async function bindConnections(ctx, agentId, target, wire, status) {
  const choices = connectionChoices(ctx);
  if (!choices.size || ctx.values["dry-run"]) return status;
  if (!DIGEST.test(status.snapshot)) throw ctx.cli.fail(2, "Review a complete source snapshot before selecting destination connections.");
  for (const name of choices.keys()) if (!(status.tool_connections ?? []).some(item => item.name === name))
    throw ctx.cli.fail(2, `The uploaded setup has no tool requirement named ${JSON.stringify(name)}.`);
  const snapshot = status.snapshot;
  for (const [name, connection] of choices) {
    status = target.workspace !== null && target.workspace !== undefined
      ? await wire.call("POST", `/agents/${enc(agentId)}/source/tools/${enc(name)}/bind`, { snapshot, connection_id: connection })
      : await wire.call("POST", `/agents/${enc(agentId)}/source/tools`, { snapshot, tool: name, server: connection });
    requireSetupScope(ctx, status);
    if (status.snapshot !== snapshot) throw ctx.cli.fail(2, "The source snapshot changed while choosing connections; review the current setup before retrying.");
  }
  return status;
}

async function finish(ctx, agentId, target, wire, { connectOnly = false, digest, summary = {}, connectionsBound = false, reviewedSelection } = {}) {
  let status = await wire.call("GET", `/agents/${enc(agentId)}/source`);
  requireSetupScope(ctx, status);
  if (digest && status.snapshot !== digest) throw ctx.cli.fail(2, "The destination's source snapshot changed; inspect the agent before finishing setup.");
  if (reviewedSelection && canonical(reviewedSelectionOf(status.tool_selection)) !== canonical(reviewedSelectionOf(reviewedSelection)))
    throw ctx.cli.fail(2, "The destination selection changed after review. Review the current setup before finishing; no Move was sent.");
  if (!connectionsBound) status = await bindConnections(ctx, agentId, target, wire, status);
  const selectedDigest = digest ?? status.snapshot;
  if (!["ready", "moved"].includes(status.state) || status.blockers?.length || !DIGEST.test(selectedDigest)) return blocked(ctx, target, status, agentId, wire.scrub, summary);
  if (!connectOnly && !status.moved) {
    await wire.call("POST", `/agents/${enc(agentId)}/source/move`, { snapshot: selectedDigest });
    status = await wire.call("GET", `/agents/${enc(agentId)}/source`);
    requireSetupScope(ctx, status);
  }
  if (!connectOnly && (status.moved !== true || status.current_snapshot !== selectedDigest || status.state !== "moved" || status.blockers?.length)) throw ctx.cli.fail(1, "The destination has not confirmed managed execution of this snapshot. Read this agent's source status before retrying.");
  const agent = await wire.call("GET", `/agents/${enc(agentId)}`);
  const result = { ...summary, scope: "setup", status: connectOnly ? "connected" : "deployed", target: target.base, agent_id: agentId,
    exclusions: JSON.parse(wire.scrub.cut(JSON.stringify(status.exclusions ?? summary.exclusions ?? []))),
    ...(status.tool_selection?.native_exclusions?.length ? { destination_native_exclusions: status.tool_selection.native_exclusions } : {}),
    snapshot: selectedDigest, ...(status.repository ? { repository: JSON.parse(wire.scrub.cut(JSON.stringify(status.repository))) } : {}), ...(typeof agent.revision === "string" ? { revision_id: agent.revision } : {}),
    ...(typeof agent.console_url === "string" ? { console_url: wire.scrub.cut(agent.console_url) } : {}) };
  say(ctx.io, connectOnly ? "The setup is saved as a draft in AgentRun Console. Open the agent's Tools settings and choose Finish setup when its requirements are ready."
    : "The agent is Ready in AgentRun Console. New runs execute on AgentRun with the copied setup.");
  print(ctx.io, result);
  return 0;
}

const destinationExclusions = ctx => [...new Set(ctx.values["exclude-native"] ?? [])];
const stableSelection = selection => Object.fromEntries(["snapshot", "source_tools", "added_tools", "catalog_tools", "catalog_digest"]
  .filter(key => selection?.[key] !== undefined).map(key => [key, selection[key]]));
const reviewedSelectionOf = selection => ({ ...stableSelection(selection), revision: selection?.revision, native_exclusions: selection?.native_exclusions ?? [] });
function nativeExclusionReview(ctx, status, proposed) {
  const selection = status.tool_selection;
  if (status.scope !== "setup" || !DIGEST.test(status.snapshot) || selection?.snapshot !== status.snapshot
      || typeof selection.revision !== "string" || !selection.revision || selection.revision.length > 200
      || !Array.isArray(selection.source_tools) || !Array.isArray(selection.added_tools ?? selection.catalog_tools)
      || !Array.isArray(selection.native_exclusions ?? []) || (selection.native_exclusions ?? []).some(name => name !== "subagents"))
    throw ctx.cli.fail(2, "The destination did not provide a complete snapshot and revision for this native exclusion. Read the current setup before changing it.");
  return { snapshot: status.snapshot, revision: selection.revision, native_exclusions: proposed };
}
function nativeExclusionAccepted(status, before, request) {
  return status.scope === "setup" && status.enabled !== false && ["ready", "moved", "needs_attention"].includes(status.state) && status.snapshot === request.snapshot
    && status.tool_selection?.snapshot === request.snapshot
    && typeof status.tool_selection.revision === "string" && !!status.tool_selection.revision
    && status.tool_selection.revision !== request.revision
    && canonical(status.tool_selection.native_exclusions) === canonical(request.native_exclusions)
    && canonical(stableSelection(status.tool_selection)) === canonical(stableSelection(before.tool_selection));
}
async function applyNativeExclusion(ctx, agentId, target, wire, status, proposed) {
  const request = nativeExclusionReview(ctx, status, proposed);
  if (canonical(status.tool_selection.native_exclusions ?? []) === canonical(proposed)) return status;
  const path = `/agents/${enc(agentId)}/source`;
  try {
    const accepted = await wire.call("PUT", `${path}/native-exclusions`, request, target.token, { readbackOnly: true });
    if (nativeExclusionAccepted(accepted, status, request)) return accepted;
  } catch (error) {
    if (!error.outcomeUnknown) throw error;
  }
  // A readback can prove the projection was accepted, but an uncertain write never proceeds to Move in this command.
  let accepted = false;
  try { accepted = nativeExclusionAccepted(await wire.call("GET", path), status, request); } catch { /* no write replay */ }
  print(ctx.io, { status: accepted ? "native_exclusion_confirmed" : "native_exclusion_unknown", agent_id: agentId,
    target: target.base, snapshot: request.snapshot, proposed_destination_native_exclusions: proposed,
    ...(accepted ? { destination_native_exclusions: proposed } : {}),
    resume: { command: "deploy", args: ["--connected", agentId, "--to", target.base, ...(target.workspace ? ["--workspace", target.workspace] : []), "--dry-run"] } });
  throw ctx.cli.fail(1, accepted
    ? "The native exclusion is confirmed by source status. No Move was sent after the interrupted reply. Review this agent with --connected --dry-run, then confirm Finish setup."
    : "The native exclusion change is not confirmed. No change was resent and no Move was sent. Read this agent's source status and resolve the pending outcome before another write.");
}

export async function deployConnected(ctx, agentId, target, { fetch: fetcher } = {}) {
  if (!ID.test(agentId)) throw ctx.cli.fail(2, "--connected requires an existing agent ID.");
  const wire = transport(ctx, target, fetcher);
  let status = await wire.call("GET", `/agents/${enc(agentId)}/source`);
  requireSetupScope(ctx, status);
  const proposed = destinationExclusions(ctx);
  if (proposed.length) {
    const request = nativeExclusionReview(ctx, status, proposed);
    const preview = { status: "preview", scope: status.scope, target: target.base, workspace_id: target.workspace ?? null, agent_id: agentId,
      state: status.state, snapshot: request.snapshot, revision: request.revision,
      exclusions: status.exclusions ?? [], destination_native_exclusions: status.tool_selection.native_exclusions ?? [],
      proposed_destination_native_exclusions: proposed, blockers: status.blockers ?? [],
      ...Object.fromEntries(["files", "bytes", "skills", "tools"].filter(key => Number.isSafeInteger(status[key])).map(key => [key, status[key]])) };
    if (ctx.values["dry-run"]) { print(ctx.io, JSON.parse(wire.scrub.cut(JSON.stringify(preview)))); return 0; }
    say(ctx.io, wire.scrub.cut(`Reviewed snapshot ${request.snapshot}, revision ${request.revision}. Omit ${proposed.join(", ")} only in this destination; the uploaded files, skills and local setup stay unchanged.`));
    if (!await confirmation(ctx, `Apply this native exclusion to agent ${agentId}?`)) return 2;
    status = await applyNativeExclusion(ctx, agentId, target, wire, status, proposed);
  }
  if (connectionChoices(ctx).size && !ctx.values["dry-run"]) {
    if (!await confirmation(ctx, `Apply the selected tool connections and finish setup for agent ${agentId}?`)) return 2;
    status = await bindConnections(ctx, agentId, target, wire, status);
  }
  if (!["ready", "moved"].includes(status.state) || status.blockers?.length) return blocked(ctx, target, status, agentId, wire.scrub);
  if (ctx.values["dry-run"]) { print(ctx.io, { status: "preview", scope: status.scope, target: target.base, workspace_id: target.workspace ?? null, agent_id: agentId, state: status.state, snapshot: status.snapshot,
    exclusions: JSON.parse(wire.scrub.cut(JSON.stringify(status.exclusions ?? []))),
    ...(status.tool_selection?.native_exclusions?.length ? { destination_native_exclusions: status.tool_selection.native_exclusions } : {}) }); return 0; }
  if (!connectionChoices(ctx).size && !await confirmation(ctx, `Finish setup for connected agent ${agentId} in AgentRun Console?`)) return 2;
  if (status.moved === true && status.current_snapshot !== status.snapshot) {
    const connection = status.connection;
    if (!connection || !ID.test(connection.connector_id) || !ID.test(connection.target_id)) throw ctx.cli.fail(2, "The destination did not identify this agent's source connection.");
    const credential = savedConnector(ctx, agentId, connection, target, wire);
    if (!credential) throw ctx.cli.fail(2, "This setup has a newer snapshot waiting to apply. Retry the original --from command on its source machine so its private connection can finish the update.");
    wire.scrub.add(credential);
    await wire.call("POST", `/connectors/${enc(connection.connector_id)}/targets/${enc(connection.target_id)}/sync/grant`, {}, credential);
    status = await wire.call("GET", `/agents/${enc(agentId)}/source`);
    requireSetupScope(ctx, status);
  }
  return finish(ctx, agentId, target, wire, { digest: status.snapshot, connectionsBound: true, ...(proposed.length ? { reviewedSelection: status.tool_selection } : {}) });
}

/** The user-facing command checks the destination before discovery and uses the installed source reader. */
export async function localSetup(ctx, { connectOnly = false, fetch: fetcher, capture, now } = {}) {
  connectionChoices(ctx);
  let target = targetOf(ctx);
  if (ctx.values.connected !== undefined) {
    if (connectOnly || ctx.args.length || ["from", "source-agent", "profile", "force", "params", "pause-source", "agent", "name", "exclude-tool", "exclude-skill"].some(key => ctx.values[key] !== undefined)) throw ctx.cli.fail(2, "--connected selects an existing console agent; do not combine it with a local source or package options.");
    if (destinationExclusions(ctx).some(name => name !== "subagents"))
      throw ctx.cli.fail(2, "--connected supports only --exclude-native subagents; other exclusions require an explicitly reviewed local capture.");
    target = await supported(ctx, target, undefined, fetcher);
    return deployConnected(ctx, ctx.values.connected, target, { fetch: fetcher });
  }
  const selection = selected(ctx);
  outsideProject(ctx, selection.project);
  target = await supported(ctx, target, selection.runtime, fetcher);
  if (!capture) {
    const { SERVE_PACKAGE } = await import("./start.mjs");
    try { capture = (await import(`${SERVE_PACKAGE}/deployment-source`)).deploymentSource; }
    catch { throw ctx.cli.fail(5, "This CLI's matching source exporter is unavailable. Update the AgentRun CLI before deploying a local setup."); }
  }
  let captured;
  try { captured = await capture({ ...selection, environment: ctx.env, secretValues: [target.token] }); }
  catch (error) {
    const code = CAPTURE_DETAILS.has(error?.code) ? error.code : "source_unavailable";
    const detail = CAPTURE_DETAILS.get(code).has(error?.message) ? ` ${error.message}` : "";
    throw ctx.cli.fail(2, `The local setup could not be captured (${code}).${detail} Nothing was uploaded.`);
  }
  return deployCapturedSetup(ctx, captured, target, { fetch: fetcher, connectOnly, now });
}

export const SOURCE_OPTIONS = { workspace: { type: "string" }, from: { type: "string" }, "source-agent": { type: "string" }, profile: { type: "string" }, name: { type: "string" }, "dry-run": { type: "boolean" },
  "exclude-tool": { type: "string", multiple: true }, "exclude-native": { type: "string", multiple: true }, "exclude-skill": { type: "string", multiple: true }, "tool-connection": { type: "string", multiple: true } };
export const SOURCE_HELP = [
  ["--workspace ID", "require the authenticated destination to be this workspace; sign in there first"],
  ["--from HARNESS", "deploy agent settings and skills from a discovered supported harness; SOURCE selects its configuration folder, without uploading application code or Git history"],
  ["--source-agent NAME", "the selected named Claude Code or OpenCode agent, including discovered OpenCode namespaces"], ["--profile NAME", "the selected Codex profile"],
  ["--name NAME", "the console agent's name when first connected"], ["--dry-run", "inspect a local setup or connected agent without uploading or deploying"],
  ["--exclude-tool NAME", "explicitly omit this MCP requirement and report it in the import review; repeatable"],
  ["--exclude-native NAME", `explicitly omit a native integration (${NATIVE_EXCLUSIONS.join(", ")}); with --connected, only Codex subagents without recapturing; repeatable`],
  ["--exclude-skill ID", "explicitly omit one skill and its assets using its full ID from dry-run skill_selections; repeatable"],
  ["--tool-connection NAME=ID", "bind a source MCP to the reviewed destination connection; repeatable"],
];
export const CONNECT = { command: ["connect"], pathParams: ["project"], argsOptional: true,
  summary: "Connect and copy a selected local agent setup into AgentRun Console, ready for deployment",
  route: ["POST /connectors/enrollment", "POST /connectors", "POST /connectors/{connector_id}/import", "POST /connectors/{connector_id}/targets/{target_id}/sync"],
  options: { ...SOURCE_OPTIONS, to: { type: "string" }, yes: { type: "boolean" } },
  help: [...SOURCE_HELP, ["--to URL", "cloud, or the selected AgentRun Console server's address"], ["--yes", "copy the selected setup without an interactive confirmation"]],
  run: ctx => localSetup(ctx, { connectOnly: true }) };
