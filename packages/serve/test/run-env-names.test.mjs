// run-env.ts' list held to the code a run's process loads: the files reachable from run-child.ts (the run's process's
// entry) and secrets.ts, through static imports and dynamic ones (a literal, or a const of the file naming one; any other
// is listed below, with why).
//
// Every variable that code reads by name (a *_ENV table's names included) is on the list (forRun), a secret (a run's come on its pipe, fd 3), or named
// below as no run's, with why: a setting missing from the list would be cut from the run that reads it, so this fails
// first. Every name on the list is read by that code, or by the package named beside it in PACKAGE_SETTINGS: a name no
// code of the run reads is a name the list need not pass. No name on it is a secret's, key-shaped, the platform's, or
// shaped like a Kubernetes service link's.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";
import { dynamicReadFindings, indexedEnvReads, RUN_ENV_DYNAMIC_READS } from "./fixtures/run-env-read-names.mjs";

const RUN_ENV = await import("../dist/runner/run-env.js");
const { forRun, PACKAGE_SETTINGS, RUN_ENV_NAMES } = RUN_ENV;
const { SECRET_NAMES } = await import("../dist/secrets.js");
const { keyShaped } = await import("../dist/secret-name.js");
const { TIER_ENV } = await import("../dist/model.js");
const { HARNESS_MODEL_ENV } = await import("../dist/harness.js");
const { BROWSER_PRICES, priceEnvOf } = await import("../dist/browser-cost.js");

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const ENTRIES = ["serve/src/runner/run-child.ts", "serve/src/secrets.ts"];

/** The dynamic imports whose module the scan can't name, by file and expression, each with why none is agentrun's code
 *  a run reads its variables in. Only shrinks. */
const DYNAMIC = {
  "computer/src/vendor-sdk.ts name": "a computer vendor's SDK, an npm package of its own",
  "serve/src/model.ts pathToFileURL(faux).href": "the faux model's module, a test's",
  "serve/src/model.ts pathToFileURL(env[FAUX_UPSTREAM_ENV]).href": "the faux upstream's module, a test's",
  "serve/src/harness-install.ts pathToFileURL(inTree(root, specifier)!).href": "an installed harness's own module (its npm package)",
  "run-adapters/src/schema-check.ts ./metaschema-2020.js": "ajv's compiled JSON Schema 2020-12 check, written into dist at the build (scripts/build-metaschema.mjs), with no source here; it reads no variable",
  "serve/src/decisions.ts pathToFileURL(env[name]).href": "a faux decision provider's module, a test's",
  "serve/src/tools.ts pathToFileURL(faux).href": "a faux tool's module, a test's",
  "serve/src/web-run.ts pathToFileURL(faux).href": "the faux web's module, a test's",
  "serve/src/runner/meta-tools.ts new URL(\"./ranking.js\", import.meta.resolve(\"@earendil-works/pi-codemode\")).href": "pi-codemode's ranking module, an npm package",
};

/** Each workspace package's name, to its folder and exports. */
const WORKSPACE = new Map(readdirSync(PACKAGES).flatMap((dir) => {
  try {
    const pkg = JSON.parse(readFileSync(join(PACKAGES, dir, "package.json"), "utf8"));
    return [[pkg.name, { dir: join(PACKAGES, dir), exports: pkg.exports }]];
  } catch {
    return [];
  }
}));

const sourceOf = (path) => {
  const base = path.replace(/\.m?js$/, "");
  for (const ext of [".ts", ".mts", ".tsx", "/index.ts"]) if (existsSync(base + ext)) return base + ext;
  return existsSync(path) && statSync(path).isFile() ? path : undefined;
};

/** The file `spec`, imported from `from`, is: a workspace source file, null for a module outside the workspace, undefined
 *  where the scan can't tell. */
function resolveSpec(from, spec) {
  if (spec.startsWith(".")) return sourceOf(resolve(dirname(from), spec)) ?? undefined;
  const match = /^(@[^/]+\/[^/]+|[^/@][^/]*)(\/.*)?$/.exec(spec);
  const pkg = match && WORKSPACE.get(match[1]);
  if (!pkg) return null;
  const key = match[2] ? `.${match[2]}` : ".";
  let target = pkg.exports?.[key] ?? (key === "." && typeof pkg.exports === "string" ? pkg.exports : undefined);
  if (target && typeof target === "object") target = target.import ?? target.default ?? target.node;
  return typeof target === "string" ? sourceOf(join(pkg.dir, target.replace(/\/dist\//, "/src/"))) : undefined;
}

/** The files a run's process can load from ENTRIES, the outside modules they import, and each dynamic import the scan
 *  couldn't name, as "<file> <expression>". */
function reach() {
  const sources = new Map();
  const outside = new Set();
  const unnamed = new Set();
  const queue = ENTRIES.map((entry) => join(PACKAGES, entry));
  while (queue.length) {
    const file = queue.pop();
    if (sources.has(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    sources.set(file, source);
    const consts = new Map();
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isStringLiteral(declaration.initializer)) consts.set(declaration.name.text, declaration.initializer.text);
    }
    const take = (spec) => {
      if (spec.startsWith("node:") || spec.startsWith("bun:")) return;
      const found = resolveSpec(file, spec);
      if (found) queue.push(found);
      else if (found === null) outside.add(spec);
      else unnamed.add(`${relative(PACKAGES, file)} ${spec}`);
    };
    const visit = (node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const typeOnly = ts.isImportDeclaration(node) ? Boolean(node.importClause?.isTypeOnly) : node.isTypeOnly;
        if (!typeOnly) take(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [arg] = node.arguments;
        const spec = arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) ? arg.text : arg && ts.isIdentifier(arg) ? consts.get(arg.text) : undefined;
        if (spec !== undefined) take(spec);
        else unnamed.add(`${relative(PACKAGES, file)} ${arg?.getText(source)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { sources, files: [...sources.keys()].map((file) => relative(PACKAGES, file)), outside, unnamed };
}
const REACH = reach();

const N = "([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|PATH|HOME|TMPDIR|TZ|LANG|USER|SHELL|TERM)";
const READS = [
  new RegExp(`\\benv(?:\\?\\.|\\.)${N}\\b`, "g"),
  new RegExp(`\\benv\\[\\s*["'\`]${N}["'\`]\\s*\\]`, "g"),
  new RegExp(`\\b[A-Z0-9_]*_ENV\\b\\s*(?::[^=\\n]+)?=\\s*["'\`]${N}["'\`]`, "g"),
  new RegExp(`envValue\\([^,]+,\\s*["'\`]${N}["'\`]`, "g"),
  new RegExp(`\\bEnv\\(\\s*["'\`]${N}["'\`]`, "g"),
];
const NAME = new RegExp(`^${N}$`);
const printer = ts.createPrinter({ removeComments: true });

/** Folders whose *_ENV tables name settings no run's process reads, each with why. Only shrinks. */
const TABLES_NOT_A_RUNS = {
  "computer/src/conformance/": "the conformance CLI's own settings (COMPUTER_* and AGENTRUN_COMPUTER_LIVE_*): its --provider modules read them in the CLI's process, never in a run's",
};

/** The variable names a `*_ENV` table names: each string value, a variable's name, of an object literal given to a const
 *  whose name ends in _ENV (as it is, `as const`, `satisfies`, or in Object.freeze). Code reads them by the table's field
 *  (envValue(env, TABLE[field])), which no pattern in READS sees. */
function tableNames(source) {
  const found = [];
  const unwrap = (node) => {
    while (node) {
      if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
      else if (ts.isCallExpression(node) && node.arguments.length === 1 && node.expression.getText(source) === "Object.freeze") node = node.arguments[0];
      else return node;
    }
    return node;
  };
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /_ENV$/.test(node.name.text) && node.initializer) {
      const table = unwrap(node.initializer);
      if (table && ts.isObjectLiteralExpression(table)) {
        for (const property of table.properties) if (ts.isPropertyAssignment(property) && ts.isStringLiteral(property.initializer) && NAME.test(property.initializer.text)) found.push(property.initializer.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Each variable name the files read (as env.NAME, env["NAME"], a *_ENV constant or table naming it, envValue(env,
 *  "NAME") or Env("NAME")), comments left out, with the files that read it. */
function readNames(sources, root) {
  const where = new Map();
  const add = (name, file) => where.set(name, [...(where.get(name) ?? []), file]);
  for (const [path, source] of sources) {
    const file = relative(root, path);
    const text = printer.printFile(source);
    for (const re of READS) for (const match of text.matchAll(re)) add(match[1], file);
    if (!Object.keys(TABLES_NOT_A_RUNS).some((folder) => file.startsWith(folder))) for (const name of tableNames(source)) add(name, file);
  }
  return where;
}
function addIndexedNames(reads, indexed) {
  for (const { name, file } of indexed.resolved) reads.set(name, [...(reads.get(name) ?? []), file]);
}
const READ = readNames(REACH.sources, PACKAGES);
const INDEXED = indexedEnvReads(REACH.sources, PACKAGES, resolveSpec);
addIndexedNames(READ, INDEXED);
const COMPUTED_READS = [
  ["serve/src/model.ts", [...Object.values(TIER_ENV), ...Object.values(HARNESS_MODEL_ENV)].flatMap((name) => [name, `${name}_PRICE`])],
  ["serve/src/browser-cost.ts", Object.keys(BROWSER_PRICES).map(priceEnvOf)],
];
for (const [file, names] of COMPUTED_READS) {
  for (const name of names) READ.set(name, [...(READ.get(name) ?? []), file]);
}

/** Variables the code a run's process loads reads by name that no run's process is started with, each with why. */
const NOT_FOR_RUN = {
  AGENTRUN_COMMAND_GRANTS: "the runner enforces command grants and sends its decision over the run channel",
  AGENTRUN_JEV_ROUTE: "the runner binds the judge at startup and passes its methods over the run channel",
  AGENTRUN_JEV_OPERATOR_RUN_USD: "the host alone sets and enforces the operator Jev ceiling before sending a request",
  GIT_CONFIG_COUNT: "a shell command's own git config count, read from the environment the command is about to be handed (runner/operator-github.ts githubCommandEnv appends after it), never from the run's process's",
  AGENTRUN_EMBEDDED_GRANT: "the installation's device reservation, read at API and runner startup and withheld by RUNNER_ONLY",
  AGENTRUN_EMBEDDED_GRANTS: "the installation's list of device reservations, withheld by RUNNER_ONLY like the single grant",
  AGENTRUN_OWNED_COMPUTERS: "the operator's switch for a person's own computers, read by the server and the runner at their start and withheld by RUNNER_ONLY",
  AGENTRUN_KEEP_UNSAVED_FILES: "the operator's switch for a sandbox kept for files its last save left, read by the runner for the claim's computer and withheld by RUNNER_ONLY",
  AGENTRUN_RUN_FOLDER: "the name a run's own folder has in its commands (run-tools.ts env), set for each command and read from no environment here",
  AGENTRUN_ONE_FILE_SYSTEM: "the operator's switch for runs that work on their agent's one folder, read by the server at a run's start and withheld by RUNNER_ONLY: the run's launch carries it",
  AGENTRUN_SECRETS_FD: "where a run's keys come from: childEnv sets it for the run, never from the runner's",
  AGENTRUN_SECRETS_LEN: "how long a run's keys are: childEnv sets it for the run, never from the runner's",
  AGENTRUN_CODE_MODE_HOST_JAIL: "the jail Codex's code-mode host wrapper runs its host under: the Codex adapter sets it for Codex's app-server alone (host-jail.ts), from AGENTRUN_SCRIPT_JAIL, never from the runner's",
  AGENTRUN_CODE_MODE_HOST_PATH: "the real host's path the Codex adapter checked, which the code-mode host wrapper runs under the jail: set for Codex's app-server alone (host-jail.ts), never from the runner's",
  AGENTRUN_PROXY_URL: "the model proxy's address that Grok's model table reads: the ACP adapter sets it for Grok's own process (grok-proxy.ts GROK_PROXY_ENV), never from the runner's",
  GROK_AGENT_HOST_SOCKET: "the socket Grok's agent host listens on: the ACP adapter sets it for Grok's own process (grok-proxy.ts GROK_PROXY_ENV), never from the runner's",
  AGENTRUN_WRITE_B64: "a short write's bytes: Groundbox's adapter sets it for that one call in the computer (computer/src/groundbox.ts WRITE_ENV), never from the runner's",
  DOCKER_HOST: "the docker daemon the runner's computers start on: a run's process starts no container (its computer is the runner's, run-child-deps.ts computerForClaim), and the daemon is root's",
  DOCKER_CONTEXT: "the docker CLI's context, as DOCKER_HOST",
  DOCKER_CONFIG: "the docker CLI's config folder, which holds its registry credentials: as DOCKER_HOST",
  WAYLAND_DISPLAY: "the person's desktop, for the server's opener (host.ts canOpen): a run opens no window",
  OTEL_EXPORTER_OTLP_ENDPOINT: "the runner's own telemetry export: runner/main.ts keeps every OTEL_* to the runner (RUNNER_ONLY)",
  OTEL_EXPORTER_OTLP_HEADERS: "as OTEL_EXPORTER_OTLP_ENDPOINT; it may hold the exporter's credential",
  OTEL_EXPORTER_OTLP_TIMEOUT: "as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: "as OTEL_EXPORTER_OTLP_HEADERS",
  OTEL_RESOURCE_ATTRIBUTES: "as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_SDK_DISABLED: "as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_SERVICE_NAME: "as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_TRACES_SAMPLER: "as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_TRACES_SAMPLER_ARG: "as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "the runner's own log export (otel/logs-on.ts): as OTEL_EXPORTER_OTLP_ENDPOINT",
  OTEL_EXPORTER_OTLP_LOGS_HEADERS: "as OTEL_EXPORTER_OTLP_HEADERS",
  OTEL_LOGS_EXPORTER: "as OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "as OTEL_EXPORTER_OTLP_ENDPOINT: the runner exports a run's trace (otel/tracer.ts tracePosts)",
  OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "as OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT",
  SENTRY_ENVIRONMENT: "the runner's own error reporting: run-env.ts RUNNER_ONLY keeps every SENTRY_* to the runner",
  AGENTRUN_CARRIED_KEYS: "which keys a run carries: childEnv sets it for the run (redact.ts CARRIED_NAMES_ENV), never from the runner's",
  AGENTRUN_JEV_SERVER_PAYS: "whether the server pays for the run's Jev: childEnv sets it for the run (absorbed.ts SERVER_PAYS_JEV_ENV), never from the runner's",
  AGENTRUN_VIEWER_FD: "the live viewer's descriptor: childEnv sets it for the run (browser-live.ts VIEWER_FD_ENV), never from the runner's",
  AGENTRUN_CODEX_ATTACH_FD: "a Codex session's front's descriptor: childEnv sets it for the run (runner/codex-run-front.ts ATTACH_FD_ENV), never from the runner's",
  AGENTRUN_RUN_OOM_SCORE_ADJ: "the score a run's process raises itself to for the OOM kill: childEnv sets it for the run (oom-score.ts RUN_OOM_SCORE_ENV), never from the runner's",
  AGENTRUN_RUN_COMPILED: "the folder of a run's process's compiled code: childEnv sets it for the run (runner/run-compiled-env.ts RUN_COMPILED_ENV), never from the runner's",
  AGENTRUN_PANE_BRIDGE: "a pane's tool bridge: its driver sets it for the pane's own process (pane-bridge.ts), never from the runner's",
  AGENTRUN_PANE_RUNNER_CWD: "a pane's working folder: its driver sets it for the pane's own process (claude-attach.ts, agy-attach.ts), never from the runner's",
  AGENTRUN_WEBHOOK_URL: "the server's own outbound webhook (webhooks.ts webhookFromEnv), read by the CLI's start alone: a run sends no message",
  AGENTRUN_EMAIL_HOOK_URL: "the server's own email hook (email-hook.ts emailHookFrom), read by the CLI's start alone: a run's sends go to the server, which posts them",
  AGENTRUN_KEEP: "the runner enables a kept second computer for offload",
  AGENTRUN_OFFLOAD: "the switch for a run's second computer (offload-names.ts): the runner reads it and answers its run whether it may (held.ts offloadOffered)",
  AGENTRUN_MESSAGE_CHECK: "the server's switch for its message check (message-check.ts messageCheckFrom), read by the CLI's start alone: a runner reads whether messages are checked from the server's settings row, never its environment",
  AGENTRUN_TEAM_OPEN: "the most workers a lead may have open, the server's to read at its start and write on the lead's launch (env-switch.ts teamBoundsFrom): a run's process reads it there",
  AGENTRUN_TEAM_STARTS: "the most workers a lead may start, as AGENTRUN_TEAM_OPEN",
  AGENTRUN_PHONE_CALLS: "the server's switch for making a phone provider's calls for its runners (phone-calls.ts), read by the CLI's start alone: a runner reads whether it does from the server's settings row, never its environment",
  AGENTRUN_MESSAGE_FILES: "the server's switch for files on a message (runner/presence.ts MESSAGE_FILES_ENV), read by the server's start alone: a runner delivers the files a message's row names, whatever it says",
  AGENTRUN_DEVICE_ANSWERS: "the server's switch for what a question may ask of a person's device (device-answers.ts), read by the server's start alone: a run reads the kinds kept with its launch, never its environment",
  AGENTRUN_LIVE_LOCATION: "the server's switch for a place a person shares while an agent works (device-answers.ts), read by the server's start alone: a run reads it among the kinds kept with its launch, never its environment",
  AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS: "whether an agent's deletion takes its folder off its workspace's disk (archil-routes.ts removeAgentFolder), read by the server's purge alone: a run's process deletes no agent",
  AGENTRUN_UPLOAD_RETENTION: "how long the server keeps uploaded files no run names (uploads-archil.ts), read by its sweep alone: a run's process removes none",
  AGENTRUN_LIVE_STALL_MS: "the server's liveness bound (server.ts liveStallMsOf): a run's process answers no health check",
  AGENTRUN_STORE_POOL_SIZE: "the store's own: run-env.ts runEnv keeps every AGENTRUN_STORE_* to the runner (RUNNER_ONLY) before childEnv",
  AGENTRUN_STORE_SCHEMA: "as AGENTRUN_STORE_POOL_SIZE",
  AGENTRUN_STORE_MIGRATION_LOCK_MS: "the server's Postgres migration policy, withheld by RUNNER_ONLY",
  AGENTRUN_STORE_MIGRATION_STATEMENT_MS: "as AGENTRUN_STORE_MIGRATION_LOCK_MS",
  AGENTRUN_STORE_MIGRATION_VALIDATION_MS: "as AGENTRUN_STORE_MIGRATION_LOCK_MS",
  AGENTRUN_STORE_MIGRATION_ATTEMPTS: "as AGENTRUN_STORE_MIGRATION_LOCK_MS",
  AGENTRUN_STORE_MIGRATION_BACKOFF_MS: "as AGENTRUN_STORE_MIGRATION_LOCK_MS",
  AGENTRUN_MIGRATE: "whether the server migrates its Postgres store at its start (migrate.ts migrateMode), read where a store is opened: a run's process opens none",
  AGENTRUN_EXPERIMENTAL_CODEX_TUI: "the server opt-in to a terminal attach, read by attach-clis.ts",
  AGENTRUN_PANES_PER_AGENT: "how many of an agent's panes may be live at once, read by the server at its start and at a pane's start (pane-names.ts), never by a run's process",
  AGENTRUN_SERVE_HARNESS_RECIPES: "the host's recipe file list, read at bootstrap before a run starts",
  AGENTRUN_SERVE_HARNESS_MODULES: "the host's module file list, read at bootstrap before a run starts",
  AGENTRUN_OTLP_LOGS_ENDPOINT: "the runner's second collector address, withheld by RUNNER_ONLY",
};

function unlistedReads(reads) {
  return [...reads.entries()].flatMap(([name, files]) =>
    forRun(name, "") || SECRET_NAMES.includes(name) || keyShaped(name) || name in NOT_FOR_RUN
      ? [] : [`${name} (${[...new Set(files)].join(", ")})`]);
}

function lintFixture(t, entry, supporting = {}, dispositions = new Map()) {
  const root = mkdtempSync(join(tmpdir(), "run-env-lint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sources = { "entry.ts": entry, ...supporting };
  const parsed = new Map();
  for (const [file, source] of Object.entries(sources)) {
    const path = join(root, file);
    writeFileSync(path, source);
    parsed.set(path, ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  }
  const reads = readNames(parsed, root);
  const indexed = indexedEnvReads(parsed, root, resolveSpec);
  addIndexedNames(reads, indexed);
  return [...unlistedReads(reads), ...dynamicReadFindings(indexed.dynamic, dispositions)];
}

test("the env lint follows a const destructured from a literal dynamic import", (t) => {
  const result = lintFixture(t, 'const { NAME: SETTING } = await import("./values.js"); void env[SETTING];', {
    "values.ts": 'export const NAME = "FIXTURE_DYNAMIC_IMPORT_ENV";',
  });
  assert.deepEqual(result, ["FIXTURE_DYNAMIC_IMPORT_ENV (entry.ts)"]);
});

test("a runtime read disposition covers only the named reader and occurrence", (t) => {
  const dispositions = new Map([["entry.ts read env[name]", 1]]);
  const read = "function read(env, name) { return env[name]; }";
  assert.deepEqual(lintFixture(t, read, {}, dispositions), []);
  assert.deepEqual(lintFixture(t, read + "\nfunction other(env, name) { return env[name]; }", {}, dispositions),
    ["unresolved env[name] (entry.ts:2, other)"]);
  assert.deepEqual(lintFixture(t, "function read(env, name) { return env[name] ?? env[name]; }", {}, dispositions),
    ["unresolved env[name] (entry.ts:1, read)"]);
  assert.deepEqual(lintFixture(t, "", {}, dispositions), ["unused disposition: entry.ts read env[name]"]);
});

test("a runtime read disposition cannot move between same-named methods", (t) => {
  const dispositions = new Map([["entry.ts First.read env[name]", 1]]);
  const method = "read(env, name) { return env[name]; }";
  for (const declare of [
    (name) => `const ${name} = { ${method} };`,
    (name) => `class ${name} { ${method} }`,
  ]) {
    assert.deepEqual(lintFixture(t, declare("First"), {}, dispositions), []);
    assert.deepEqual(lintFixture(t, declare("Second"), {}, dispositions), [
      "unresolved env[name] (entry.ts:1, Second.read)",
      "unused disposition: entry.ts First.read env[name]",
    ]);
  }
  assert.deepEqual(lintFixture(t, `class First { static ${method} }`, {}, dispositions), [
    "unresolved env[name] (entry.ts:1, First.static read)",
    "unused disposition: entry.ts First.read env[name]",
  ]);
});

test("the env lint reports an unlisted read through a plain constant", (t) => {
  assert.deepEqual(lintFixture(t, 'const SETTING = "FIXTURE_UNLISTED_ENV"; void env[SETTING];'),
    ["FIXTURE_UNLISTED_ENV (entry.ts)"]);
});

test("the env lint follows an imported alias and its re-export", (t) => {
  const result = lintFixture(t, 'import { SOURCE as SETTING } from "./barrel.js"; void env?.[SETTING];', {
    "barrel.ts": 'export { NAME as SOURCE } from "./values.js";',
    "values.ts": 'const VALUE = `FIXTURE_ALIAS_ENV`; export const NAME = (VALUE as string);',
  });
  assert.deepEqual(result, ["FIXTURE_ALIAS_ENV (entry.ts)"]);
});

test("the env lint uses the binding visible from the indexed read", (t) => {
  const result = lintFixture(t, `
    const SETTING = "PATH";
    void env[SETTING];
    function read(env) {
      const SETTING = "FIXTURE_SHADOW_ENV";
      return env[SETTING];
    }
  `);
  assert.deepEqual(result, ["FIXTURE_SHADOW_ENV (entry.ts)"]);
});

test("the env lint refuses an unexplained runtime-indexed read", (t) => {
  assert.deepEqual(lintFixture(t, "function read(env, name) { return env[name]; }"),
    ["unresolved env[name] (entry.ts:1, read)"]);
});

test("the env lint reports a cyclic alias as unresolved", (t) => {
  assert.deepEqual(lintFixture(t, "const A = B; const B = A; void env[A];"),
    ["unresolved env[A] (entry.ts:1, <module>)"]);
});

test("the env lint permits allowed names and ignores writes, comments and strings", (t) => {
  const result = lintFixture(t, `
    const SETTING = "PATH";
    void env[SETTING];
    const WRITE = "FIXTURE_WRITE_ENV";
    env[WRITE] = "value";
    delete env[WRITE];
    for (env[WRITE] of values) {}
    // void env.FIXTURE_COMMENT_ENV;
    const words = "void env[WRITE]";
  `);
  assert.deepEqual(result, []);
});

test("the env lint detects compound writes that also read a setting", (t) => {
  assert.deepEqual(lintFixture(t, 'const SETTING = "FIXTURE_COMPOUND_ENV"; env[SETTING] ??= "value";'),
    ["FIXTURE_COMPOUND_ENV (entry.ts)"]);
});

/** A Kubernetes service's link variables' names: <SERVICE>_SERVICE_HOST, _SERVICE_PORT[_NAME], _PORT_<n>_<PROTO>[...]. */
const SERVICE_LINK = /_SERVICE_HOST$|_SERVICE_PORT(_[A-Z0-9_]+)?$|_PORT_\d+_(TCP|UDP|SCTP)(_ADDR|_PORT|_PROTO)?$/;

test("the scan reaches the code a run's process loads, and names every module it imports but those listed with why", () => {
  assert.ok(REACH.files.length > 500 && REACH.files.includes("serve/src/workflow/runner.ts") && REACH.files.includes("run-adapters-codex/src/harness.ts"), `the files a run's process loads (${REACH.files.length})`);
  assert.ok(READ.size > 100 && READ.has("AGENTRUN_MAX_RUNS") && READ.has("ANTHROPIC_BASE_URL"), `the names they read (${READ.size})`);
  assert.ok(READ.has("AGENTRUN_ARCHIL_REGION"), "a *_ENV table's names are read (archil-settings.ts ARCHIL_SETTINGS_ENV)");
  for (const folder of Object.keys(TABLES_NOT_A_RUNS)) assert.ok(REACH.files.some((file) => file.startsWith(folder)), `${folder} is named as no run's tables, yet a run's code loads nothing there: take it off`);
  const unnamed = [...REACH.unnamed].map((one) => one.replace(/\s+/g, " "));
  assert.deepEqual(unnamed.filter((one) => !(one in DYNAMIC)), [], "a dynamic import the scan can't name: name its module, or list it with why");
  assert.deepEqual(Object.keys(DYNAMIC).filter((one) => !unnamed.includes(one)), [], "listed as a dynamic import the scan can't name, yet none is there: take it off the list");
});

test("every variable the code a run's process loads reads by name is one it is started with, a secret, or named as no run's", () => {
  assert.deepEqual(unlistedReads(READ), [], "a variable a run's code reads that is neither passed to a run (run-env.ts) nor named as no run's");
  for (const name of Object.keys(NOT_FOR_RUN)) {
    assert.equal(forRun(name, ""), false, `${name} is named as no run's, yet run-env.ts passes it`);
    assert.ok(READ.has(name), `${name} is named as no run's, yet no code of a run reads it: take it off the list`);
  }
});

test("every runtime-indexed read has an exact disposition", () => {
  assert.deepEqual(dynamicReadFindings(INDEXED.dynamic, RUN_ENV_DYNAMIC_READS), []);
});

/** The folder of package `name`, as this test's package resolves it. */
function packageDir(name) {
  let dir = dirname(fileURLToPath(import.meta.resolve(name)));
  while (!existsSync(join(dir, "package.json")) || JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name !== name) dir = dirname(dir);
  return dir;
}

/** Whether any .js file under `dir` names `name` as a word. */
function names(dir, name) {
  const word = new RegExp(`\\b${name}\\b`);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() ? entry.name !== "node_modules" && names(path, name) : /\.m?js$/.test(entry.name) && word.test(readFileSync(path, "utf8"))) return true;
  }
  return false;
}

test("every name a run's process is started with is read by its code, or by the package named beside it, which its code loads", () => {
  // The process's own and the locale's are read by Node, the C library and the programs a run starts, not by name here.
  const unread = [...RUN_ENV_NAMES].filter((name) => !READ.has(name) && !(name in PACKAGE_SETTINGS) && !RUN_ENV.PROCESS_ENV.includes(name) && !RUN_ENV.LOCALE_ENV.includes(name));
  assert.deepEqual(unread, [], "a name on run-env.ts' list that no code of a run reads: take it off");
  for (const [name, pkg] of Object.entries(PACKAGE_SETTINGS)) {
    assert.ok([...REACH.outside].some((spec) => spec === pkg || spec.startsWith(`${pkg}/`)), `${name}'s reader, ${pkg}, is not loaded by a run's code`);
    assert.ok(names(packageDir(pkg), name), `${pkg} never names ${name}`);
  }
});

test("no name a run's process is started with is a secret's, key-shaped, the platform's or a service link's, and a service's link address is refused under a listed name", () => {
  for (const name of RUN_ENV_NAMES) {
    assert.ok(!SECRET_NAMES.includes(name) && !keyShaped(name), `${name} is a secret's name`);
    assert.ok(!/^(NF_|KUBERNETES_)/.test(name) && !["GOOGLE_APPLICATION_CREDENTIALS", "HOSTNAME"].includes(name), `${name} is the platform's`);
    assert.ok(!SERVICE_LINK.test(name), `${name} is shaped like a Kubernetes service link's`);
  }
  assert.equal(forRun("AGENTRUN_SERVE_PORT", "7340"), true, "a listed setting named like a port, holding a port, passes");
  for (const proto of ["tcp", "udp", "sctp"]) assert.equal(forRun("AGENTRUN_SERVE_PORT", `${proto}://10.96.7.7:7340`), false, `a service named agentrun-serve's link address (${proto}://) does not`);
});

/** Each name pi-ai's providers' auth asks for (its own table, and what each provider's auth reads): a run's model reads
 *  them in the run's process, where only what the list passes is. */
async function piAiNames() {
  const { findEnvKeys } = await import("@earendil-works/pi-ai/compat");
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const { withLocalModels } = await import("../dist/local-models.js");
  const every = new Proxy({}, { get: () => "set" });
  const found = new Set();
  for (const { id } of withLocalModels(builtinModels()).getProviders()) {
    await withLocalModels(builtinModels({ authContext: { env: async (name) => void found.add(name), fileExists: async () => false } })).getAuth(id);
    for (const name of findEnvKeys(id, every) ?? []) found.add(name);
  }
  return found;
}

test("every name a run's model's provider reads beside its key reaches the run's process: pi-ai's providers' settings are on the list, their keys come on the pipe", async () => {
  const found = await piAiNames();
  assert.ok(found.has("GOOGLE_CLOUD_PROJECT") && found.has("OPENAI_API_KEY"), `pi-ai's providers' names (${found.size})`);
  const cut = [...found].filter((name) => !forRun(name, "") && !SECRET_NAMES.includes(name) && !keyShaped(name));
  assert.deepEqual(cut, [], "a provider's setting the list would cut from the run that reads it: add it to run-env.ts PACKAGE_SETTINGS");
});

/** The names pi-ai's code reads by name with getProviderEnvValue that a run's process is not started with, each with why.
 *  Every other name it reads that way is on run-env.ts' list. */
const PI_AI_WITHHELD = {
  AWS_ACCESS_KEY_ID: "Bedrock's key: a secret, handed on the run's pipe when its model is Bedrock's (model.ts PROVIDER_KEYS)",
  AWS_SECRET_ACCESS_KEY: "as AWS_ACCESS_KEY_ID",
  AWS_SESSION_TOKEN: "as AWS_ACCESS_KEY_ID",
  AWS_BEARER_TOKEN_BEDROCK: "as AWS_ACCESS_KEY_ID",
  GOOGLE_APPLICATION_CREDENTIALS: "a file of the runner's own Google identity (its service account's key): a run's Vertex model is reached on its own key (GOOGLE_CLOUD_API_KEY, on its pipe), never as the runner",
  AWS_WEB_IDENTITY_TOKEN_FILE: "a file of the runner's own AWS identity (a workload's token): a run's Bedrock model is reached on the keys on its pipe, never as the runner",
  AWS_CONTAINER_CREDENTIALS_FULL_URI: "where the runner's container gets its own AWS role's keys: as AWS_WEB_IDENTITY_TOKEN_FILE",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "as AWS_CONTAINER_CREDENTIALS_FULL_URI",
  PI_OAUTH_CALLBACK_HOST: "the address a person's interactive sign-in listens on for its callback: a run signs in to no provider",
};

/** Each name pi-ai's code passes to getProviderEnvValue as a string, read from its installed dist: its providers' settings
 *  and keys, as each request and sign-in reads them. */
function piAiReadNames() {
  const found = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.m?js$/.test(entry.name)) for (const match of readFileSync(path, "utf8").matchAll(/getProviderEnvValue\(\s*["'`]([A-Za-z0-9_]+)["'`]/g)) found.add(match[1]);
    }
  };
  walk(join(packageDir("@earendil-works/pi-ai"), "dist"));
  return found;
}

test("every name pi-ai reads with getProviderEnvValue reaches a run's process, or is named here as withheld, with why: a new one fails until it is classed", () => {
  const found = piAiReadNames();
  assert.ok(found.size > 20 && found.has("AZURE_OPENAI_BASE_URL") && found.has("AWS_REGION"), `the names pi-ai reads (${found.size})`);
  const unclassed = [...found].filter((name) => !forRun(name, "") && !(name in PI_AI_WITHHELD));
  assert.deepEqual(unclassed, [], "a name pi-ai reads that a run's process is not started with and is not named as withheld: add it to run-env.ts PACKAGE_SETTINGS, or to PI_AI_WITHHELD with why");
  for (const name of Object.keys(PI_AI_WITHHELD)) {
    assert.equal(forRun(name, ""), false, `${name} is named as withheld, yet run-env.ts passes it`);
    assert.ok(found.has(name), `${name} is named as withheld, yet pi-ai no longer reads it: take it off`);
  }
});
