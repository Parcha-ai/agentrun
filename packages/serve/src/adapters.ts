// What serve hands a harness's adapter: each adapter's factory (claudeOf, codexOf, opencodeOf, which the harness table
// names: harness-table.ts), with serve's own model, price and endpoint (provider.ts), under the run's confinement, and the
// harness's own web search where the run's web_search resolves native and the harness has one (its facts). claude-agent's
// Claude Agent SDK and codex's Codex load from a verified image install or from the data's first-use
// install (harness-install.ts); opencode's pinned CLI that is missing says so with the one line that installs it: an npm
// install beside serve, or, when serve runs from npx, the npx line that runs it with the missing package.
import { writeHarnessLine } from "./harness-log-sink.js";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { calculateCost, type Model, type ModelCost, type Usage } from "@earendil-works/pi-ai";
import type { AdapterFacts, AgentAdapter, HarnessWire, SessionSpec } from "@parcha/agentrun-kernel";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { CODEX_VERSION, facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import type { CodexCheck, HeldStateSeed } from "@parcha/agentrun-harness-codex";
import { facts as openCodeFacts } from "./harness-opencode/facts.js";
import { apiOnlyRefusal, bakedCheck, bakeRefusal, checkInstallParent, CLAUDE_SDK, claudeCliIn, codexBinaryIn, type HarnessPins, HarnessNotInstalled, harnessesOf, installDirOf, installLacking, installLine, installRoot, loadSdk, type LoadedSdk, runtimeFetchRefused, shellWord } from "./harness-install.js";
import { namesHarness } from "./harness-allow.js";
import { type FoundOpenCode, openCodeIn, openCodePlatform, OPENCODE_VERSION } from "./harness-opencode/binary.js";
import { commandData } from "./harness-owned.js";
import { dropHeldCodexStateSeed, holdCodexStateSeed } from "./codex-seed-held.js";
import { planOf } from "./chatgpt-plan.js";
import { DATA_ENV, defaultData } from "./files.js";
import { type HarnessEntry, harnessOf, onAdapter } from "./harness-table.js";
import { GATEWAY_OUTPUT, gatewayBilledCost, MODEL_PROVIDER, type ModelRef } from "./model.js";
import { goLimits, goPlanOf } from "./opencode-go.js";
import { OLLAMA_PROVIDER } from "./ollama-provider.js";
import { HarnessUnavailable, heldRefusedProvider, type InstallFix, type Provider, providerFor } from "./provider.js";
import { keyShaped } from "./secret-cut.js";
import { servedSkills } from "./learn/workflow-draft.js";
import { runKeyOf } from "./key-refusal.js";
import type { SkillCheck, SkillFiles } from "./skills.js";
import { planeOf } from "./tool-plane.js";
import { askedWords } from "./questions.js";
import { NATIVE_SEARCH_ALLOWANCE_TOKENS } from "./cap.js";
import { serveFile } from "./serve-file.js";

/** This server's version: an npx line names it, so the server it runs is the one that said what was missing. */
const SERVE_VERSION: string = JSON.parse(readFileSync(serveFile("package.json"), "utf8")).version;

/** Whether this server runs from npx's cache (`npx @parcha/agentrun-serve`), where there is no project to install a
 *  package into: npm keeps what npx runs under `<npm cache>/_npx/<hash>/node_modules`. Read from where this file is, not
 *  from npm's environment (`npm_command=exec`), which every child of an npm command inherits and which npx sets too
 *  when it runs a copy a project installed, whose fix stays `npm install`. */
export const startedByNpx = (file: string = fileURLToPath(import.meta.url)): boolean => file.split(sep).includes("_npx");

/** Set by `npx @parcha/agentrun` on the server it starts: that command's package at its version
 *  (`@parcha/agentrun@0.3.0`), so a hint names the command the person ran, not the server's own. */
export const NPX_PACKAGE_ENV = "AGENTRUN_NPX_PACKAGE";

/** The package each harness needs beside the server, as an npx line adds it. */
const HARNESS_PACKAGES = ["opencode-ai"];

/** The version of `name` installed where Node would look for it from `from`, or undefined. */
export function installedHere(name: string, from: string = fileURLToPath(import.meta.url)): string | undefined {
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    const manifest = join(dir, "node_modules", name, "package.json");
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
        if (pkg.name === name && typeof pkg.version === "string") return pkg.version;
      } catch {}
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * How the person started this server, for a command that starts it the same way again: the agentrun launcher's package
 * when it made the start (NPX_PACKAGE_ENV, `@parcha/agentrun@<version>`), npx's `-y ` as they ran it, and the flags after
 * any --data (startedWith): the port they named, and the browser as they had it (`npx @parcha/agentrun` opens it unless
 * --no-open, agentrun-serve only with --open).
 */
function startedAs(env: NodeJS.ProcessEnv): { launcher: string | undefined; yes: string; flags: string } {
  const door = env[NPX_PACKAGE_ENV];
  const launcher = door !== undefined && /^@parcha\/agentrun@\d[\w.+-]*$/.test(door) ? door : undefined;
  const port = env[STARTED_PORT_ENV];
  const open = env[STARTED_OPEN_ENV];
  const flags = [...(port && /^\d{1,5}$/.test(port) ? [`--port ${port}`] : []), ...(launcher ? (open === "0" ? ["--no-open"] : []) : open === "1" ? ["--open"] : [])];
  return { launcher, yes: env.npm_config_yes === "true" ? "-y " : "", flags: flags.map((flag) => ` ${flag}`).join("") };
}

/**
 * The one command that starts this same AgentRun again with `spec` beside it: the command the person ran
 * (`npx @parcha/agentrun`, which NPX_PACKAGE_ENV names, or the server's own), this server's version, every other
 * harness's package already here (so following one harness's hint never takes another away), and `--data` with this
 * server's store, so the command opens this same store: always after `npx @parcha/agentrun`, whose own store
 * (~/.agentrun) is not the server's default, and after the server's own command when the store is not its default.
 */
export function npxLine(spec: string, env: NodeJS.ProcessEnv = {}, installed: (name: string) => string | undefined = installedHere): string {
  const { launcher: command, yes, flags } = startedAs(env);
  const own = spec.slice(0, spec.lastIndexOf("@"));
  const kept = HARNESS_PACKAGES.filter((name) => name !== own).flatMap((name) => {
    const version = installed(name);
    return version ? [`${name}@${version}`] : [];
  });
  // Pinned even after a command that depends on this server: an older one (0.3.1) fetches the server on its own.
  const packages = [...(command ? [command] : []), `@parcha/agentrun-serve@${SERVE_VERSION}`, ...kept, spec];
  const data = env[DATA_ENV];
  const named = data && (command || resolve(data) !== resolve(defaultData(env))) ? ` --data ${shellWord(resolve(data))}` : "";
  return `npx ${yes}${packages.map((name) => `-p ${name}`).join(" ")} ${command ? "agentrun" : "agentrun-serve"}${named}${flags}`;
}

/** The first of `base`, `base-2`, `base-3`… that is not there. */
const freeName = (base: string, exists: (path: string) => boolean): string => {
  let name = base;
  for (let n = 2; exists(name); n++) name = `${base}-${n}`;
  return name;
};

/** Set by the agentrun launcher (start.mjs) on the server it starts when the installer's command (install.sh's
 *  <root>/bin/agentrun) is what runs it: that command's path. The person's login shell has that command, never npx or
 *  the installer's Node, so a refusal names it. */
export const INSTALLED_COMMAND_ENV = "AGENTRUN_INSTALLED_COMMAND";

/** Whether `a` and `b` name one file through any symlink (a home folder reached by a link): their real paths when both
 *  are there, else the paths as given. */
const sameFile = (a: string, b: string): boolean => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
};

/** The file a shell runs for `agentrun` on `path`: the first executable one in its folders, in order, or undefined. */
const agentrunOnPath = (path: string): string | undefined => {
  for (const dir of path.split(":")) {
    if (!dir) continue;
    const found = join(dir, "agentrun");
    try {
      if (statSync(found).isFile()) {
        accessSync(found, constants.X_OK);
        return found;
      }
    } catch {}
  }
  return undefined;
};

/** The installer's command as the person types it: `agentrun` when that is what their PATH runs (the installer adds its
 *  folder to the login shell's), else its path, so a paste never starts another install's copy found earlier on PATH. */
const typedCommand = (command: string, env: NodeJS.ProcessEnv): string => {
  const first = agentrunOnPath(env.PATH ?? "");
  return first !== undefined && sameFile(first, command) ? "agentrun" : shellWord(command);
};

/**
 * A start the agentrun launcher made (NPX_PACKAGE_ENV: by npx, or by the installer's bin/agentrun and its service, the
 * same launcher) that a data directory refused because an earlier version wrote it (store.ts StoreFromEarlierVersion,
 * or SchemaVersionUnknown on an earlier release's store): the refusal's own first line,
 * then the two ways on as commands to paste. That command keeps its data in ~/.agentrun wherever it is run, so a new
 * folder alone is not a new AgentRun. First, the old folder moved aside whole, so the same command starts this version
 * where it was, and the earlier version still opens what it holds; then this version on a new, empty folder: the same
 * command with --data. Nothing is deleted either way. The command is the one that started this server, as the launcher
 * says (INSTALLED_COMMAND_ENV): the installer's, else npx's; never read from what the folder holds.
 *
 * The installer keeps its Node, its packages and its command in the folder beside the data (install.sh: node/, lib/,
 * bin/agentrun). When that command started this from the folder refused, it or its service has no npx at hand, moving
 * the folder takes the command, and the service starts on the refused folder whatever another command says. So there the
 * one way on is the folder moved aside, then the installer run again for this same version (by default it installs the
 * latest). Any other error, or a start the launcher did not make, is undefined: the refusal's own words stand.
 */
export function earlierDataRefusal(error: unknown, data: string, env: NodeJS.ProcessEnv = {}, exists: (path: string) => boolean = existsSync): string | undefined {
  const refused = error as { name?: unknown; message?: unknown; found?: unknown; known?: unknown } | undefined;
  const earlier = refused?.name === "StoreFromEarlierVersion" || (refused?.name === "SchemaVersionUnknown" && typeof refused.found === "number" && typeof refused.known === "number" && refused.found < refused.known);
  const { launcher, yes, flags } = startedAs(env);
  if (!earlier || typeof refused?.message !== "string" || launcher === undefined) return undefined;
  const dir = resolve(data);
  const installed = env[INSTALLED_COMMAND_ENV] ? resolve(env[INSTALLED_COMMAND_ENV]) : undefined;
  const command = installed === undefined ? `npx ${yes}${launcher}` : typedCommand(installed, env);
  // The launcher's own folder when --data names none (agentrun start.mjs): this same command opens `dir` again with no
  // --data only when `dir` is it.
  const launcherData = resolve(commandData(env));
  const aside = freeName(`${dir}-earlier`, exists);
  const mv = `mv ${shellWord(dir)} ${shellWord(aside)}`;
  const back = `The earlier version opens the old data with --data ${shellWord(aside)}.`;
  // The store's own refusal already says to add them again; an earlier release's schema says it only in the lines cut here.
  const again = refused.name === "SchemaVersionUnknown" ? " Add your agents, MCP servers, keys and sign-ins again in this version." : "";
  // Through real paths: a home folder reached by a link names the same command.
  if (installed !== undefined && sameFile(installed, join(dir, "bin", "agentrun"))) {
    const version = launcher.slice(launcher.lastIndexOf("@") + 1);
    return [
      refused.message.split("\n")[0],
      `To keep all of it and start this version in ${dir}: ${mv}, then run the installer again for this version: curl -fsSL https://agentrun.ai/install | sh -s -- --version ${version}. Moving the folder takes the installer's Node, packages and command with it (node/, lib/, bin/agentrun); the installer puts this version's back.`,
      back,
      `Nothing is deleted.${again}`,
    ].join("\n");
  }
  const fresh = freeName(`${dir}-new`, exists);
  return [
    refused.message.split("\n")[0],
    // Moved aside first: every later command (doctor, the harness commands) then finds this version where it looks with
    // nothing more to remember; a new folder means the same --data on each of them.
    `To keep all of it where the earlier version still opens it and start this version in ${dir}: ${mv}, then ${command}${dir === launcherData ? "" : ` --data ${shellWord(dir)}`}${flags}. ${back}`,
    `Or start this version on a new, empty folder: ${command} --data ${shellWord(fresh)}${flags}`,
    `  (every later agentrun command then takes the same --data: without it, they open ${launcherData})`,
    `Either way, nothing is deleted.${again}`,
  ].join("\n");
}

/** The port the server was started on when `--port` named one, and whether `--open` was given (1 or 0): set by its CLI
 *  for itself and its runs (startedWith), read by npxLine, so a hint keeps them. */
export const STARTED_PORT_ENV = "AGENTRUN_SERVE_PORT";
export const STARTED_OPEN_ENV = "AGENTRUN_SERVE_OPEN";

/** What the server's CLI records of how it was started (STARTED_PORT_ENV, STARTED_OPEN_ENV). */
export function startedWith({ port, open }: { port?: string; open: boolean }): Record<string, string> {
  return { ...(port !== undefined ? { [STARTED_PORT_ENV]: port } : {}), [STARTED_OPEN_ENV]: open ? "1" : "0" };
}

/** `message` with an adapter's own install line (`npmLine`, which installs `spec` into a project) as the npx line that
 *  starts this same AgentRun with `spec` beside it (npxLine), when the server runs from npx. Any other message is left
 *  as it is. */
export function installHint(message: string, npmLine: string, spec: string, npx = startedByNpx(), env: NodeJS.ProcessEnv = {}, installed?: (name: string) => string | undefined): string {
  if (!npx || !message.includes(npmLine)) return message;
  const line = `restart AgentRun with it: ${npxLine(spec, env, installed)}`;
  return message.includes(`install it with: ${npmLine}`) ? message.replace(`install it with: ${npmLine}`, line) : message.replace(npmLine, line);
}

/** For tests: a JSON `{command, args?, env?, idleMs?}` that speaks Codex's app-server protocol in place of Codex, and the bound
 *  on its quiet in an open turn (the adapter's idleMs) when given. agentrun-harness-codex takes it only under its own guard
 *  (AGENTRUN_CODEX_STANDIN=1, under a test runner). */
export const CODEX_STANDIN_ENV = "AGENTRUN_SERVE_CODEX_STANDIN";

/** A test's stand-in for Codex (CODEX_STANDIN_ENV), read: its command, and the bounds a test shortens (`idleMs`, the
 *  app-server's; `attachGraceMs`, `attachIdleMs` and `attachFirstMs`, the hold for clients, runner/codex-run-front.ts). */
export const codexStandIn = (env: NodeJS.ProcessEnv): { command: string; args?: string[]; env?: Record<string, string>; idleMs?: number; attachGraceMs?: number; attachBackgroundMs?: number; attachIdleMs?: number; attachFirstMs?: number } | undefined =>
  env[CODEX_STANDIN_ENV] ? JSON.parse(env[CODEX_STANDIN_ENV]) : undefined;

/** For tests: a JSON `{command, args?, env?}` that speaks `opencode serve`'s HTTP API in place of OpenCode. The OpenCode
 *  adapter (src/harness-opencode) takes it only under its own guard (AGENTRUN_OPENCODE_STANDIN=1, under a test runner). */
export const OPENCODE_STANDIN_ENV = "AGENTRUN_SERVE_OPENCODE_STANDIN";

/** Whether a test's stand-in runs in place of harness `id`'s own CLI in `env` (CODEX_STANDIN_ENV, OPENCODE_STANDIN_ENV):
 *  its adapter then loads nothing installed, so a run of it needs no first-use install. */
export const standsIn = (id: string, env: NodeJS.ProcessEnv): boolean => (id === codexFacts.id && Boolean(env[CODEX_STANDIN_ENV])) || (id === openCodeFacts.id && Boolean(env[OPENCODE_STANDIN_ENV]));

/** The event of a harness's own lines in its log (harnessLog): its model proxy's refusals, failures and stops' counts. */
export const HARNESS_LOG_EVENT = "harness";

/**
 * A harness's log: one JSON line per call (`{at, event, message, ...}`), to its runner's log in a run's own process
 * (harnessLogTo), else to this process's stderr. A request's path loses its query string,
 * and every value of the environment's key-shaped variables is cut out of the line, so a key a client sent in either
 * place, or one serve holds, never reaches the log. A run's harness is handed the run's redactors too (`redact`,
 * AdapterNeeds.redact): what they hold (the run's front's token, a key its claim opened) is cut as the run's other
 * output is, so a value the harness prints never reaches the runner's stderr whole.
 */
export function harnessLog(harness: string, env: NodeJS.ProcessEnv, write: (line: string) => void = writeHarnessLine, redact?: (text: string) => string) {
  // Every own name, enumerable or not: an environment object may hold a key it does not list.
  const secrets = Object.getOwnPropertyNames(env)
    .map((name) => [name, env[name]] as const)
    .filter(([name, value]) => keyShaped(name) && typeof value === "string" && value.length >= 8)
    .map(([, value]) => value as string);
  const cut = (text: string) => {
    const once = secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text);
    return redact ? redact(once) : once;
  };
  // Every string is cut before it is serialized, field names included: JSON escapes a quote or a backslash, and a
  // secret holding one would no longer match in the line. An object that serializes itself (toJSON) is cut as what it
  // gives. The line is cut again after, as a backstop.
  // toJSON is called once per value, as JSON.stringify does: what it returns is not asked again (one that returns
  // `this` would never end), though the values inside it are.
  const scrub = (value: unknown, asked = false): unknown => {
    if (typeof value === "string") return cut(value);
    if (!asked && value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") return scrub((value as { toJSON(): unknown }).toJSON(), true);
    if (Array.isArray(value)) return value.map((inner) => scrub(inner));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, inner]) => [cut(name), scrub(inner)]));
    return value;
  };
  return (message: string, fields: Record<string, unknown> = {}): void => {
    const { path, ...rest } = fields;
    const line = JSON.stringify(scrub({ at: new Date().toISOString(), event: HARNESS_LOG_EVENT, harness, message, ...rest, ...(typeof path === "string" ? { path: path.split("?")[0] } : {}) }));
    write(`${cut(line)}\n`);
  };
}

/** What an adapter's own setup error says installing fixes, by the code its facts name for each: none for any other error. */
export function fixOf(facts: AdapterFacts, error: unknown): InstallFix | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return code === facts.install.codes.install ? "install" : code === facts.install.codes.pins ? "pins" : undefined;
}

/** How a reason found at the start's probe ends (harness.ts' harnessOffers), which is the only one: what is installed
 *  after it shows once AgentRun restarts. */
const RESTART: Record<InstallFix, string> = { install: "once it is installed, restart AgentRun to pick it up", pins: "once the pinned build is installed, restart AgentRun" };

/** The reason the start's probe gives for `error`: its message, ending with the restart (RESTART) where installing is
 *  the fix. A message whose install line is npx's has no `fix`: running that line is the restart. */
export function startReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const fix = error instanceof HarnessUnavailable ? error.fix : undefined;
  return fix ? `${message.replace(/\.$/, "")}; ${RESTART[fix]}.` : message;
}

/** A HarnessUnavailable for an adapter's own setup `error`: its message, with the line that installs the harness when it
 *  names none, and with the adapter's own install line (its facts') made npx's where serve runs from npx (installHint):
 *  installing is its fix unless the line became npx's, which restarts AgentRun itself. */
function unavailable(facts: AdapterFacts, error: unknown, npx: boolean, env: NodeJS.ProcessEnv): HarnessUnavailable {
  const message = (error as Error).message;
  const said = message.includes("npm install") ? message : `${message} (${facts.install.npmLine})`;
  const hinted = installHint(said, facts.install.npmLine, facts.install.spec, npx, env);
  return new HarnessUnavailable(hinted, hinted === said ? fixOf(facts, error) : undefined);
}

/** A child's command under the run's confinement (noNewPrivsPrefix): only added in front. */
export type ConfineChild = (child: Readonly<{ command: string; args: string[] }>) => { command: string; args: string[] };
/** What a run's adapter needs of serve: its model, the catalog that prices it as it prices pi's runs, the run's
 *  confinement for the harness's own process, and the skills it loads itself (claude-agent's, codex's and opencode's,
 *  which its own check took: skills.ts), and the run's clock when a template eval case sets one (claude-agent's turn date
 *  reads it; absent, the real clock). `heldRefusal`: the words a held run's model was refused in at its create
 *  (run-launch.ts hold.refused): its provider is the stand-in that refuses every request in them (providerOf).
 *  `skillArgs`: claude-agent hands a skill the arguments the model's Skill call gives it (its `$ARGUMENTS`), set only on a
 *  server that serves its owner alone (serves-others.ts); elsewhere the model's arguments are dropped, and the skill loads
 *  by its name alone. `installRoot`: the folder of the harness's install its claim's look already found holding
 *  (cli-run-spec.ts: the image's install, held to its seal), loaded from without another look. `noImageInstall`: that
 *  look found the image holds none, so opencodeOf takes no look of its own. `apiOnly`: the run's server is API-only by the
 *  store's word (cli-run-spec.ts), whatever this environment says; opencodeOf alone reads it. `cliVouch`: the claim's
 *  runner's pass of the harness's binary there (harness-table.ts vouch: claude-agent's CLI, Codex's binary with its
 *  code-mode hosts), which a run's own process keeps in place of its own sha256 reads and `--version` while those are the
 *  same files; handed only with the image's install the claim's look found (cli-run-spec.ts), never from the environment. `codexStateSeed`: the seed of Codex's state databases
 *  its runner holds in memory (startCodexStateSeed, for runs of its own user), asked for by codexOf alone.
 *  `redact`: the run's redactors as one (cli-run-spec.ts), which cut the harness's own log lines (harnessLog) as the
 *  run's other output. `subagents`: how many of its own sub-agents the harness may run at once, and how deep they may nest; none when it is left out.
 *  With them, for a harness whose sub-agents never see the session's own prompt (claude-agent's), the server's words to each
 *  as it starts (`startNote`), and to each of an earlier claim with the next work it is sent (`resumeNote`). */
export type AdapterNeeds = { /** Who pays for the run's model requests now, where that may change between its turns (CodexProvider.payer). */ payer?: string; codeModeHostJail?: import("./runner/script-jail.js").ScriptJail; subagents?: { readonly maxThreads: number; readonly maxDepth: number; readonly startNote?: string; readonly resumeNote?: string }; model: ModelRef; models: { getModel(provider: string, id: string): { cost?: Partial<ModelCost>; api?: string; contextWindow?: number; maxTokens?: number } | undefined }; confine?: ConfineChild; skills?: readonly SkillFiles[]; unpriced?: ReadonlySet<string>; now?: () => Date; zone?: string; heldRefusal?: string; skillArgs?: boolean; installRoot?: string; noImageInstall?: true; apiOnly?: boolean; cliVouch?: string; codexStateSeed?: () => Promise<HeldStateSeed | undefined>; redact?: (text: string) => string };

/** The limits of a model the route translates onto a harness's wire (`provider.fetch`: provider.ts routedProvider), for
 *  an adapter that takes them: its window and its most output tokens, from the model's pi-ai entry in the run's models
 *  (`needs.models`), the entry the route's own model is. Its window is what every request asks Ollama for
 *  (options.num_ctx: ollama-provider.ts contextOf, at most 64k), and its output ceiling half that, at most 16,384. A
 *  model of serve's gateway (MODEL_PROVIDER) takes its output ceiling alone, the one pi asks and the cap holds it at
 *  (model.ts gatewayOutputCeiling: its catalog's, at most 64,000, else 32,000), so codex and opencode on the gateway ask
 *  what pi does. None for any other model, or one with no entry: its adapter's own defaults. */
export function routedLimits(provider: Pick<Provider, "fetch">, needs: AdapterNeeds): { contextWindow?: number; maxOutputTokens?: number } {
  const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  if (!provider.fetch) {
    if (needs.model.provider !== MODEL_PROVIDER) return {};
    const ceiling = needs.models.getModel(needs.model.provider, needs.model.modelId)?.maxTokens;
    return whole(ceiling) ? { maxOutputTokens: ceiling } : {};
  }
  const entry = needs.models.getModel(needs.model.provider, needs.model.modelId);
  const [window, ceiling] = [entry?.contextWindow, entry?.maxTokens];
  return { ...(whole(window) ? { contextWindow: window } : {}), ...(whole(ceiling) ? { maxOutputTokens: ceiling } : {}) };
}

/** The output ceiling of a gateway model that takes less than GATEWAY_OUTPUT (model.ts gatewayOutputCeiling), for an
 *  adapter whose program asks its own output on Messages, straight to the gateway (claude-agent, goose): its proxy holds
 *  each request to it, so no request asks more than the model takes, or than the cap holds. None for any other model. */
export function loweredCeiling(needs: AdapterNeeds): { maxOutputTokens?: number } {
  if (needs.model.provider !== MODEL_PROVIDER) return {};
  const ceiling = needs.models.getModel(needs.model.provider, needs.model.modelId)?.maxTokens;
  return typeof ceiling === "number" && ceiling > 0 && ceiling < GATEWAY_OUTPUT ? { maxOutputTokens: ceiling } : {};
}

/** Where a run's adapter sends its model's requests (providerFor), or, for a held run its model kept from running at its
 *  create, the stand-in (heldRefusedProvider): no key is read, and its proxy refuses every request in the create's words,
 *  sending none. */
export const providerOf = (wire: HarnessWire, env: NodeJS.ProcessEnv, needs: Pick<AdapterNeeds, "model" | "heldRefusal">, who: string): Provider =>
  needs.heldRefusal !== undefined ? heldRefusedProvider(needs.model, needs.heldRefusal) : providerFor(wire, env, needs.model, who);

/** The ConfineChild that starts a child under `prefix` (the argv pi's commands start under, ending in "--"); none when
 *  the run confines nothing (macOS), since an adapter refuses a confinement that adds nothing. */
export function confineOf(prefix: readonly string[]): ConfineChild | undefined {
  if (!prefix.length) return undefined;
  return (child) => ({ command: prefix[0]!, args: [...prefix.slice(1), child.command, ...child.args] });
}

/** The util-linux `setpriv` a CLI run's process starts under. */
const SETPRIV = "/usr/bin/setpriv";

/** The argv a CLI run's process starts under for no_new_privs: `setpriv --no-new-privs --` on Linux, nothing on macOS
 *  (which has no no_new_privs). Where setpriv is not usable it throws (code `SETPRIV_UNAVAILABLE`), so the run is refused,
 *  never started unconfined. */
export function noNewPrivsPrefix(options: { noNewPrivs?: boolean; setprivPath?: string } = {}): string[] {
  const noNewPrivs = options.noNewPrivs ?? process.platform !== "darwin";
  if (!noNewPrivs) return [];
  const path = options.setprivPath ?? SETPRIV;
  try {
    if (!statSync(path).isFile()) throw new Error("not a file");
    accessSync(path, constants.X_OK);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw Object.assign(
      new Error(
        `commands run under no_new_privs (and as runAs) through setpriv (util-linux), which is not usable at ${path}: ${reason}. ` +
          "Install util-linux, point setprivPath at it, or pass noNewPrivs: false on a host that already confines commands.",
        { cause },
      ),
      { code: "SETPRIV_UNAVAILABLE" as const },
    );
  }
  return [path, "--no-new-privs", "--"];
}


/** The model key a run on `harness` (one on an adapter, by its wire's route) of `model` (the revision's; none, the host's default for the
 *  harness) takes: the one its requests carry on the route its provider below takes, as key-refusal.ts' runKeyOf names
 *  it. codex: the gateway's when AGENT_MODEL_BASE_URL is set, else OpenAI's, or OpenRouter's on OpenRouter's route;
 *  claude-agent: Anthropic's, for api.anthropic.com or ANTHROPIC_BASE_URL alike, or OpenRouter's on OpenRouter's route.
 *  None for pi, whose keys are its models' (model.ts' modelKeys). */
export function harnessModelKeys(harness: string, env: NodeJS.ProcessEnv, model?: string): string[] {
  if (!onAdapter(env, harness)) return [];
  const key = runKeyOf(env, harness, model);
  return key ? [key.field] : [];
}

/** A response's price in USD, from the same catalog that prices pi's runs and by pi-ai's own rule (calculateCost), so a
 *  harness's request and pi's are priced alike: a request whose prompt (its input, cache reads and cache writes) is past
 *  one of its model's long-context tiers is priced wholly at that tier. Null when the model has no price. The usage's
 *  input is net of the cached tokens, which are priced at their own rate; a price that names no cache rate prices them
 *  at none. On a gateway, this is what a streamed answer is booked at: its cost header is written before it is priced;
 *  where the host says its gateway bills uncached input as cache writes (AGENT_MODEL_GATEWAY_CACHE_WRITES=uncached), a
 *  Responses answer that reports no writes has its uncached input at the cache-write rate (model.ts gatewayBilledCost). */
export function priceOf(needs: AdapterNeeds) {
  return (_model: string, usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): number | null => {
    // A model serve has no price for (runModels' `unpriced`) carries a placeholder cost of zeros: unknown, never $0.
    if (needs.unpriced?.has(needs.model.modelId)) return null;
    const model = needs.models.getModel(needs.model.provider, needs.model.modelId);
    const cost = model?.cost;
    if (!cost || typeof cost.input !== "number" || typeof cost.output !== "number") return null;
    const listed: ModelCost = { input: cost.input, output: cost.output, cacheRead: cost.cacheRead ?? 0, cacheWrite: cost.cacheWrite ?? 0, ...(cost.tiers?.length ? { tiers: cost.tiers } : {}) };
    const rates = gatewayBilledCost({ ...model, provider: needs.model.provider }, listed, usage);
    const counted: Usage = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    return calculateCost({ cost: rates } as Model<never>, counted).total;
  };
}

/** The package that runs claude-agent, imported by a name the build does not resolve (a test gives its own). Its Agent
 *  SDK is not beside it: a first use installs it into the data's harnesses directory (harness-install.ts). */
const CLAUDE_PACKAGE = "@parcha/agentrun-harness-claude";
const loadClaude = (): Promise<unknown> => import(CLAUDE_PACKAGE);

/** What serve reads of the claude-agent package: the adapter, the SDK version it pins and the SDK's install line it
 *  names, this platform's suffix for the SDK's CLI package, and a runner's pass of the CLI handed to a run's process. */
type ClaudePackage = { LOCAL_STREAM_IDLE_MS: number; claudeAgentAdapter(options: Record<string, unknown>): AgentAdapter; verifyClaudeAgentCliAsync(path: string | undefined): Promise<unknown>; claudeAgentCliVouch(path: string): Promise<string | undefined>; keepClaudeAgentCliVouch(path: string, vouch: string): boolean; CLAUDE_AGENT_SDK_VERSION: string; CLAUDE_AGENT_SDK_INSTALL: string; claudeAgentPlatform(): string };

/** A runner's pass of claude-agent's CLI in the image's install at `root` (the package's claudeAgentCliVouch: its sha256
 *  against the pin, then `claude --version`, once per CLI while it stays the same file), for the claim's own process to
 *  keep (AdapterNeeds.cliVouch). None where it failed or no sha256 is pinned: that process checks the CLI itself, and
 *  refuses one that fails in the words it always has. */
export async function claudeCliVouch(root: string, load: () => Promise<unknown> = loadClaude): Promise<string | undefined> {
  const claude = (await load()) as ClaudePackage;
  const cli = claudeCliIn(root, claude.claudeAgentPlatform());
  return cli === undefined ? undefined : claude.claudeAgentCliVouch(cli);
}

/** This server's data, as `env` names it (the server sets it for itself and its runs). */
const dataOf = (env: NodeJS.ProcessEnv): string => env[DATA_ENV] || defaultData(env);

/** What claude-agent's install needs (harness-install.ts HarnessPins): the pinned SDK version, and this platform's CLI package. */
export async function claudePins(load: () => Promise<unknown> = loadClaude): Promise<HarnessPins> {
  const claude = (await load()) as ClaudePackage;
  return { version: claude.CLAUDE_AGENT_SDK_VERSION, platform: claude.claudeAgentPlatform() };
}

/** What codex's install needs: the pinned Codex version (its adapter's one constant, CODEX_VERSION), and this platform's
 *  package and the target directory its binary is in. No platform Codex ships for has none. */
export async function codexPins(): Promise<HarnessPins> {
  const codex = await import("@parcha/agentrun-harness-codex");
  const target = codex.codexTarget();
  return { version: codex.CODEX_VERSION, platform: target?.pkg ?? `${process.platform}-${process.arch}`, ...(target ? { target: target.target } : {}) };
}

/** What an image's install of OpenCode is named by: the pinned release, and this machine's platform. */
export const openCodeInstallPins = async (): Promise<HarnessPins> => ({ version: OPENCODE_VERSION, platform: openCodePlatform() });

/** A runner's pass of Codex in the image's install at `root` (the package's codexBinaryVouch: its sha256 and its
 *  code-mode hosts' against the pins, then `codex --version`, once while they stay the same files), for the claim's own
 *  process to keep (AdapterNeeds.cliVouch), as claudeCliVouch is claude-agent's. None where the install holds no binary
 *  at the pin, the check failed, or the platform's pins can't vouch (no sha256, or its code-mode host unpinned): that
 *  process checks Codex itself, and refuses one that fails in the words it always has. `how`: whether the check may start
 *  Codex (no, for a claim whose Codex starts in its jail alone). */
export async function codexVouch(root: string, how?: CodexCheck, load: () => Promise<typeof import("@parcha/agentrun-harness-codex")> = () => import("@parcha/agentrun-harness-codex")): Promise<string | undefined> {
  const codex = await load();
  const binary = codexBinaryIn(root, await codexPins());
  return binary === undefined ? undefined : codex.codexBinaryVouch(binary, undefined, how);
}

/** Whether a harness that installs on first use (its entry's `installs`) is installed whole in the image or data; true
 *  for any other harness. */
export async function harnessInstalled(harness: HarnessEntry, env: NodeJS.ProcessEnv): Promise<boolean> {
  return !harness.installs || !harness.pins || (await installLacking(harness.installs, installDirOf(dataOf(env), harness.id), await harness.pins())) === undefined;
}

/** An adapter package's own check of the skills its adapter would load (its `skillProblems`), from `load`, the package
 *  (each harness's table entry names its own: claude-agent's Skill tool; codex's, which lists them from its session's
 *  CODEX_HOME/skills; opencode's, whose instructions name them): what it refuses stays in the run's prompt (skills.ts),
 *  so its adapter is never handed a skill it throws on. None where the package has no such check: every skill stays
 *  inlined. */
export async function packageSkillCheck(load: () => Promise<unknown>): Promise<SkillCheck | undefined> {
  const pkg = (await load()) as { skillProblems?: unknown } | undefined;
  return typeof pkg?.skillProblems === "function" ? (pkg.skillProblems as SkillCheck) : undefined;
}

/** Whether a run's web_search is its harness's own search: the run's plane resolves it native and the harness has a search
 *  of its own (its facts' webSearch: claude-agent's, codex's). Its adapter then searches (nativeOptions), and the run is
 *  not also handed the host's web_search (cli-run-spec.ts), which would sit beside it. */
export const ownSearchRuns = (facts: Pick<AdapterFacts, "webSearch"> | undefined, plane: { readonly web_search?: unknown } | undefined): boolean =>
  plane?.web_search === "native" && Boolean(facts?.webSearch);

/** What a harness's adapter takes from the run's plane (tool-plane.ts) where web_search resolves native, by its own search
 *  (its facts' webSearch): `native`, the provider's search through its proxy, with the input a search request may read in
 *  beyond its body (cap.ts), which its proxy adds to that request's bound; `live`, its own live search (its adapter books
 *  each search); nothing for a harness with none. */
export function nativeOptions(facts: AdapterFacts, env: NodeJS.ProcessEnv): { webSearch?: true | "live"; webSearchAllowance?: number } {
  if (!ownSearchRuns(facts, planeOf(env))) return {};
  return facts.webSearch === "native" ? { webSearch: true, webSearchAllowance: NATIVE_SEARCH_ALLOWANCE_TOKENS } : { webSearch: "live" };
}

/** claude-agent's adapter, from `load` (the package; a test gives its own), on the Agent SDK, its CLI and the MCP library
 *  `sdkOf` loads (by default from the data's harnesses directory, where a first use installed them, and from nowhere
 *  else: harness-install.ts; from `needs.installRoot` where the claim's look found it). Not installed there, it says the
 *  command that installs it by hand. */
export async function claudeOf(env: NodeJS.ProcessEnv, needs: AdapterNeeds, load: () => Promise<unknown> = loadClaude, sdkOf: (version: string, platform: string) => Promise<LoadedSdk> = (version, platform) => loadSdk(installDirOf(dataOf(env), claudeFacts.id), { version, platform }, needs.installRoot)): Promise<AgentAdapter> {
  const claude = (await load()) as ClaudePackage;
  const dir = installDirOf(dataOf(env), claudeFacts.id);
  const line = installLine(dir, harnessOf(env, claudeFacts.id)!.installs!.lock);
  const version = claude.CLAUDE_AGENT_SDK_VERSION;
  const sdk = await sdkOf(version, claude.claudeAgentPlatform()).catch((error: Error) => {
    throw new HarnessUnavailable(error.message, "install");
  });
  // What no key fixes is said first: the adapter is built before the provider's refusal is thrown, and its construction
  // checks the SDK's version, zod and the pinned CLI (claude --version, once). The provider is read only when a session
  // opens, so an adapter built with an unusable one is never returned.
  let provider: ReturnType<typeof providerFor> | undefined;
  let refused: unknown;
  try {
    provider = providerOf(claudeFacts.wire, env, needs, claudeFacts.id);
  } catch (error) {
    refused = error;
  }
  let adapter: AgentAdapter;
  try {
    const native = { ...needs, model: claudeFacts.normalizeModel(needs.model) };
    // The CLI runs Anthropic's own id, which it knows the limits and betas of, and sends it as it is, OpenRouter too
    // (providerFor's modelId); the key goes as the endpoint takes it, and the run is priced by the catalog entry of
    // whoever bills it (its priceModel).
    const endpoint = provider ? { origin: provider.origin, credential: provider.credential, auth: provider.auth, ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.gateway ? { gateway: provider.gateway } : {}) } : { origin: "", credential: () => "" };
    // A model the route translates onto the wire (an Ollama model): its proxy forwards with the route's own fetch, and the
    // provider's own web search (nativeOptions), which the translation cannot run, is not offered. One on this machine says
    // nothing while it loads, reads its prompt or thinks, so the CLI waits it out (the runner's route.local reads the same).
    const forward = provider?.fetch ? { fetch: provider.fetch, ...(provider.priceModel.provider === OLLAMA_PROVIDER ? { streamIdleMs: claude.LOCAL_STREAM_IDLE_MS } : {}) } : {};
    const priced = provider ? { ...needs, model: provider.priceModel } : native;
    // Its CLI checked off the event loop first (hashed and run as a child), so the server goes on answering: a pass is
    // kept, and the adapter's own check answers from it. A CLI that fails its pins is the adapter's to report, in its
    // order (the SDK before the CLI). A run's own process keeps its runner's pass of the same CLI (needs.cliVouch) while
    // it is that file, unchanged, so it reads and runs nothing here; where the pass is not kept the check runs as before.
    if (needs.cliVouch && sdk.cliPath) claude.keepClaudeAgentCliVouch(sdk.cliPath, needs.cliVouch);
    await claude.verifyClaudeAgentCliAsync(sdk.cliPath);
    // The skills only when there are some: with none, the adapter keeps its Skill tool off.
    // On Claude Code's login on this machine: the login's directories in place of a provider, billed to the plan, never
    // priced here.
    // No sub-agents on it: only the host's model route books each one's requests.
    const source = provider?.login ? { login: provider.login, price: () => null } : { provider: endpoint, price: priceOf(priced) };
    // Clients on the run's own session (docs/claude-attach.md): every claude-agent session takes the Claude Code TUI through
    // its front (runner/codex-run-front.ts, claude-run-screen.ts), as every Codex session takes Codex's.
    adapter = claude.claudeAgentAdapter({ model: { default: provider?.modelId ?? native.model.modelId }, attach: true, ...source, log: harnessLog(claudeFacts.id, env, writeHarnessLine, needs.redact), sdk: sdk.sdk, sdkVersion: sdk.sdkVersion, cliPath: sdk.cliPath, mcp: sdk.mcp, ...(needs.confine ? { confine: needs.confine } : {}), ...(needs.skills?.length ? { skills: needs.skills } : {}), ...(needs.skillArgs ? { skillArgs: true } : {}), ...(needs.subagents && !provider?.login ? { subagents: needs.subagents } : {}), ...(needs.now ? { now: needs.now } : {}), ...(needs.zone ? { zone: needs.zone } : {}), ...loweredCeiling(needs), ...(provider?.fetch ? forward : nativeOptions(claudeFacts, env)) });
  } catch (error) {
    // The adapter's own install line is a project's; here Claude Code is installed into the data's harnesses directory.
    const message = (error as Error).message.split(claude.CLAUDE_AGENT_SDK_INSTALL).join(line);
    throw new HarnessUnavailable(message.includes(line) ? message : `${message.replace(/\.$/, "")}. Install ${CLAUDE_SDK}@${version} again with: ${line}`, fixOf(claudeFacts, error));
  }
  if (refused !== undefined) throw refused;
  return adapter;
}

/** Keep the exact native level or defer to the harness default. Never promote an unsupported request. */
export const thinkingFor = (facts: AdapterFacts, level: string): SessionSpec["thinking"] =>
  facts.thinking.find((supported) => supported === level) as SessionSpec["thinking"];

/** Why a runner runs no Codex at a path: another user than root and the runner could change it (walkBeyondOthers). */
class CodexWithinReach extends Error {}

/** codex's adapter, from `load` (the package; a test gives its own), on the Codex binary installed on first use into the
 *  data's harnesses directory, and from nowhere else (harness-install.ts): not installed there, or not its pinned build,
 *  it says the command that installs it by hand. A test's stand-in runs no Codex. */
/** The Codex binary installed for the data `env` names, checked against its pins (off the event loop): the one codexOf
 *  runs. Throws HarnessUnavailable, saying the command that installs it, when it is not installed there or not whole, or
 *  is not its pinned build. With `walk` (a runner about to run it as itself), the binary is walked first and nothing of
 *  it runs on a walk that says why (CodexWithinReach); it is checked, and returned, by the real path the walk ends at.
 *  `how`: whether the check may start Codex. */
async function checkedCodex(env: NodeJS.ProcessEnv, codex: typeof import("@parcha/agentrun-harness-codex"), found?: string, vouch?: string, walk?: (path: string) => { real: string } | { why: string }, how?: CodexCheck) {
  const entry = harnessOf(env, codexFacts.id)!.installs!;
  const dir = installDirOf(dataOf(env), codexFacts.id);
  const pins = await codexPins();
  // From the folder installRoot names, looked at once: the image's own install when it holds one, never through the
  // data's link, so what was checked is what runs; the folder the claim's look found holding (`found`, a run's
  // needs.installRoot), as it is.
  const root = found ?? (await installRoot(entry, dir, pins).catch((error: Error) => {
    throw new HarnessUnavailable(error.message, "install");
  }));
  const missing = entry.lacking(root, pins);
  if (missing) throw new HarnessUnavailable(new HarnessNotInstalled(entry, dir, pins.version, existsSync(root) ? `Codex in ${dir} is not whole: it lacks ${missing}` : undefined).message, "install");
  let binary = codexBinaryIn(root, pins);
  // None there (the install changed since its look): refused here, never handed to the check as nothing, which would
  // find Codex elsewhere (findCodex: CODEX_BIN, PATH) and run that.
  if (!binary) throw new HarnessUnavailable(new HarnessNotInstalled(entry, dir, pins.version, existsSync(root) ? `Codex in ${dir} is not whole: it has no binary for ${pins.platform}` : undefined).message, "install");
  if (walk) {
    const walked = walk(binary.path);
    if ("why" in walked) throw new CodexWithinReach(walked.why);
    binary = { ...binary, path: walked.real };
  }
  try {
    // A run's own process keeps its runner's pass of the same binary and hosts (`vouch`, handed only with the folder the
    // claim's look found) while they are those files, unchanged, so it reads and runs nothing here; where the pass is not
    // kept the check runs as before.
    if (vouch && found !== undefined) codex.keepCodexBinaryVouch(binary, vouch);
    // Off the event loop (the binary hashed and run as a child), so the server goes on answering; the adapter's own
    // check then answers from what this kept.
    await codex.verifyCodexAsync(binary, undefined, how);
  } catch (error) {
    const line = installLine(dir, entry.lock);
    const message = (error as Error).message.split(codex.CODEX_INSTALL).join(line);
    throw new HarnessUnavailable(message.includes(line) ? message : `${message.replace(/\.$/, "")}. Install ${entry.package}@${pins.version} again with: ${line}`, fixOf(codexFacts, error));
  }
  return binary;
}

/** The seed in `dir` (this runner's Codex version's) removed now, synchronously, when it is this process's user's: its
 *  files and folders made writable first (a run of this user may have taken that away), links removed, never followed.
 *  One of another user's stays, said. Other versions' seeds, and the work folders of makes under way in other runners on
 *  this data, are not this runner's: they stay (a make sweeps a work folder once it is old). */
function dropStateSeed(dir: string, log: (line: string) => void): void {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (st.uid !== process.getuid?.()) return log(`the Codex state seed in ${dir} is uid ${st.uid}'s, not this runner's: left as it is`);
  const writable = (path: string): void => {
    const at = lstatSync(path, { throwIfNoEntry: false });
    if (!at || at.isSymbolicLink()) return;
    chmodSync(path, at.isDirectory() ? 0o700 : 0o600);
    if (at.isDirectory()) for (const name of readdirSync(path)) writable(join(path, name));
  };
  writable(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** Where a runner keeps the seed of Codex's state databases for the data `data` (state-seed.ts): beside the installs. */
export const codexStateSeedRoot = (data: string): string => join(harnessesOf(data), "codex-state-seed");

/** `<data>/harnesses`, which a run's process (a slot's user) crosses to reach the seed under it: traverse for every user
 *  where it is not yet (writeChecked makes it 0700), and never more: no user but its owner lists it or writes in it. What
 *  it holds beside the seed is its own: each install shared read-only (shareInstall), each check's note 0600. A folder
 *  of another user's is left as it is; the runs' reads then find no seed and start as before. */
export function reachableBySlots(dir: string): void {
  let st = checkInstallParent(dir);
  if (!st) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = checkInstallParent(dir);
  }
  if (st && st.uid === process.getuid?.() && (st.mode & 0o011) !== 0o011) chmodSync(dir, (st.mode & 0o7777) | 0o011);
}

/** What makeCodexStateSeed is given beside its data: the adapter's module (tests hand their own) and a stop. */
export interface CodexStateSeedOptions {
  /** How the runner's runs run (run-child-host.ts RunIsolation): with `uid` (each run a user of its own, which can't
   *  write it) the seed is made on disk, in codexStateSeedRoot; with `process` (each run a process of the runner's own
   *  user, which could write any file of the seed) it is held in this process's memory alone (heldCodexStateSeed), and
   *  each run's process is handed a copy over its channel. None (runs in this process): none is made. */
  runsAs?: "uid" | "process";
  load?: () => Promise<typeof import("@parcha/agentrun-harness-codex")>;
  signal?: AbortSignal;
}

/**
 * The seed of Codex's state databases, made once by a runner for the binary its runs load (codexOf), in
 * codexStateSeedRoot: the binary run once in an empty home of its own, with nothing of this process's environment but
 * PATH (the adapter's makeStateSeed). Each Codex session then starts on a copy of it. The runner runs that binary as
 * itself, its check's --version and the make, only when no user but root and the runner could change it
 * (walkBeyondOthers), and by the real path the walk ends at. Said in one line: made, found, or why there is none (a Codex
 * not installed here says nothing: no run of it starts; a stop says nothing). Throws nothing.
 */
export async function makeCodexStateSeed(data: string, given: NodeJS.ProcessEnv, log: (line: string) => void, { runsAs, load = () => import("@parcha/agentrun-harness-codex"), signal }: CodexStateSeedOptions): Promise<void> {
  // The data its runs are given (DATA_ENV), so the binary and the seed's folder are the ones they look at.
  const env: NodeJS.ProcessEnv = { ...given, [DATA_ENV]: data };
  try {
    // First, before anything is awaited (the claims start beside this): the seed of this runner's Codex version is
    // removed, never taken. A run of the data owner's uid (this runner's, or an earlier one's under AGENTRUN_RUN_USER=same) could have
    // written it, rows and stamp; only a make of this start's own is given to runs.
    dropStateSeed(join(codexStateSeedRoot(dataOf(env)), CODEX_VERSION), log);
    if (env[CODEX_STANDIN_ENV] || !harnessOf(env, codexFacts.id)?.installs) return;
    const codex = await load();
    let binary: { path: string } | undefined;
    try {
      // The check and the make run Codex as this runner, outside any run's jail, after a check that hashes it: a Codex
      // another user (a slot's) could change, or swap for another file between the hash and the run, never runs here.
      // Each entry on its way must be root's or this runner's, in a folder no other user writes. (Runs of this runner's
      // own uid are not kept out by this: they could change a first-use install under the data in any case.)
      binary = await checkedCodex(env, codex, undefined, undefined, (path) => codex.walkBeyondOthers(path));
    } catch (error) {
      if (error instanceof CodexWithinReach) log(`no state seed for Codex ${codex.CODEX_VERSION} (this runner runs no Codex another user could change: ${error.message}): each Codex run makes its own databases`);
      // Not installed here, or not its build: its runs say so at their claims.
      return;
    }
    // A check that outlived the runner's wait, or its close, starts no make: the runner's claims did not wait for it.
    if (!binary || signal?.aborted) return;
    const sha256 = codex.CODEX_BINARY_SHA256[codex.codexTarget()?.target ?? ""];
    if (!sha256) return;
    // A seed on disk is shared by every run after the one that reads it: a run of the data owner's own uid could rewrite
    // it. So with every run a process of this runner's user it is held in memory, never left on disk; with runs in this
    // process, none. Said only after the binary checks, so a runner with no Codex of its pinned build hears nothing of a seed.
    if (runsAs === "process") {
      const out = await codex.holdStateSeed({ command: binary.path, version: codex.CODEX_VERSION, sha256, tmp: tmpdir(), ...(signal ? { signal } : {}) });
      if (signal?.aborted) return;
      if ("why" in out) return log(`no state seed for Codex ${codex.CODEX_VERSION} (${out.why}): each Codex run makes its own databases`);
      holdCodexStateSeed(data, out.seed);
      return log(`Codex ${codex.CODEX_VERSION}'s state seed made in ${out.ms} ms, held by this runner: each Codex run starts on a copy of it`);
    }
    if (runsAs !== "uid") return log(`no state seed for Codex ${codex.CODEX_VERSION}: this runner's runs run as its own user, the data's owner, so a run could rewrite it for the runs after it; each Codex run makes its own databases`);
    reachableBySlots(harnessesOf(dataOf(env)));
    const out = await codex.makeStateSeed({ command: binary.path, version: codex.CODEX_VERSION, sha256, root: codexStateSeedRoot(dataOf(env)), ...(signal ? { signal } : {}) });
    if (signal?.aborted) return;
    log("dir" in out ? `Codex ${codex.CODEX_VERSION}'s state seed made in ${out.ms} ms: each Codex run starts on a copy of it` : `no state seed for Codex ${codex.CODEX_VERSION} (${out.why}): each Codex run makes its own databases`);
  } catch (error) {
    if (signal?.aborted) return;
    log(`no state seed for Codex (${String((error as Error)?.message ?? error).slice(0, 200)}): each Codex run makes its own databases`);
  }
}

/** How long a runner whose runs are its own user's waits for its seed before its first claim (`ready`): many times a
 *  make's (a Codex start and five migrations: 0.3 to 0.7 s on one busy core), and short beside a runner's start. A make
 *  not done by then is stopped, not left to finish beside the claims: a run claimed beside it could write its folder
 *  before it is read. That runner's runs then start without one, as without a seed. */
export const CODEX_SEED_WAIT_MS = 5_000;

/**
 * makeCodexStateSeed started at a runner's start. With runs of a uid of their own, beside the runner's claims, never ahead
 * of them: the runner claims at once, a Codex run it claims while the make is under way starts without a seed (Codex
 * makes its own databases, as without one), and the runs after it start on copies. With runs of the runner's own user,
 * the runner waits for it (`ready`) before its first claim, so no run of its own is there to write the make's folder; at
 * most `waitMs` (CODEX_SEED_WAIT_MS), and a make not done by then is stopped and said once: `ready` returns then, whatever
 * step the make is at, and nothing it does after makes or holds a seed. A make costs a Codex start
 * and five migrations (about a third of a second, more on one core) and may wait up to 40 s on a Codex that hangs.
 * `stop` (the runner's close) kills a make under way and waits for it, so nothing of it outlives the runner, and lets go
 * of a seed it holds. `done` settles when the make ends; neither it nor `ready` ever rejects.
 */
export function startCodexStateSeed(data: string, given: NodeJS.ProcessEnv, log: (line: string) => void, options: Omit<CodexStateSeedOptions, "signal"> & { waitMs?: number } = {}): { readonly done: Promise<void>; ready(): Promise<void>; stop(): Promise<void> } {
  const stopping = new AbortController();
  const { waitMs = CODEX_SEED_WAIT_MS, ...rest } = options;
  const done = makeCodexStateSeed(data, given, log, { ...rest, signal: stopping.signal });
  let ready: Promise<void> | undefined;
  return {
    done,
    ready: () => (ready ??= (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = await Promise.race([done.then(() => false), new Promise<boolean>((resolve) => (timer = setTimeout(resolve, waitMs, true)))]);
      clearTimeout(timer);
      if (!late) return;
      // Stopped, and not waited for: a binary check still hashing (or a Codex that has not answered) never holds the
      // runner's claims past the wait. Whatever of it ends later makes and holds nothing (each step reads the signal),
      // and the runner's close still waits for it (`stop`).
      stopping.abort();
      log(`no state seed for Codex ${CODEX_VERSION}: not made in ${waitMs / 1000} s, and a make beside this runner's claims could be written by a run of its own user before it is read; each Codex run makes its own databases`);
    })()),
    stop: async () => {
      stopping.abort();
      await done;
      dropHeldCodexStateSeed(data);
    },
  };
}

export async function codexOf(env: NodeJS.ProcessEnv, needs: AdapterNeeds, load: () => Promise<typeof import("@parcha/agentrun-harness-codex")> = () => import("@parcha/agentrun-harness-codex")): Promise<AgentAdapter> {
  const codex = await load();
  const standIn = codexStandIn(env);
  // On a login whose Codex starts in its jail alone (runner/login-egress.ts), this check doesn't start it either.
  const binary = standIn ? undefined : await checkedCodex(env, codex, needs.installRoot, needs.cliVouch, undefined, { start: !planOf(env)?.hostLogin?.egress });
  // The runner's seed of Codex's state databases, given only to a run of another uid than the data owner's (a slot's),
  // which can't write it; the adapter holds the same. A data folder not made yet holds no seed.
  const runsAs = process.getuid?.();
  const owner = binary && runsAs !== undefined ? statSync(dataOf(env), { throwIfNoEntry: false })?.uid : undefined;
  const stateSeed = binary && owner !== undefined && runsAs !== owner ? { root: codexStateSeedRoot(dataOf(env)), owner } : undefined;
  // A run of the data owner's own uid (a process of its runner's user) takes the copy its runner holds in memory, asked
  // for over its channel; the adapter writes it into the session only when it is for the binary checked here.
  // One the runner can't hand (its channel failing) is none: the run starts as without one.
  const asked = binary && !stateSeed ? needs.codexStateSeed : undefined;
  const heldSeed = asked ? await Promise.resolve().then(asked).catch(() => undefined) : undefined;
  // The id as the provider's endpoint names it (providerFor): a gateway's own name for the model as model.ts chose it,
  // whole (AGENT_MODEL_GATEWAY_IDS says whether it is provider-qualified), OpenAI's model id, which chooseModel has
  // already taken out of "openai/<id>", or OpenRouter's whole slug.
  // On a ChatGPT plan: the plan's rules on its route (no output limit, no input count), billed to it, never priced here.
  const provider = providerOf(codexFacts.wire, env, needs, codexFacts.id);
  const plan = provider.billing === "plan";
  // A model the route translates onto the wire (an Ollama model): both of its proxies forward with the route's own fetch,
  // Codex's live web search, which the translation cannot run, is not offered, and its window and output ceiling are the route's (routedLimits).
  // One on this machine says nothing while it loads or reads a long prompt, so Codex waits it out (claudeOf's streamIdleMs).
  return codex.codexAdapter({ codeModeHostJail: needs.codeModeHostJail, model: provider.modelId, provider: { origin: provider.origin, credential: provider.credential, ...(plan ? { plan } : {}), ...(provider.refused ? { refused: provider.refused } : {}), ...(provider.planRefused ? { planRefused: provider.planRefused } : {}), ...(provider.egress ? { egress: provider.egress } : {}), ...(needs.payer !== undefined ? { payer: needs.payer } : {}), ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.gateway ? { gateway: provider.gateway } : {}) }, price: plan ? () => null : priceOf({ ...needs, model: provider.priceModel }), log: harnessLog(codexFacts.id, env, writeHarnessLine, needs.redact), ...routedLimits(provider, needs), ...(provider.fetch ? { fetch: provider.fetch, ...(provider.priceModel.provider === OLLAMA_PROVIDER ? { streamIdleMs: codex.LOCAL_STREAM_IDLE_MS } : {}) } : nativeOptions(codexFacts, env).webSearch === "live" ? { webSearch: "live" as const } : {}), ...(needs.confine ? { confine: needs.confine } : {}), ...(needs.subagents ? { subagents: { maxThreads: needs.subagents.maxThreads } } : {}), ...(needs.skills?.length ? { skills: needs.skills } : {}), ...(standIn ? { standIn: { command: standIn.command, ...(standIn.args ? { args: standIn.args } : {}), ...(standIn.env ? { env: standIn.env } : {}) }, ...(standIn.idleMs ? { idleMs: standIn.idleMs } : {}) } : binary ? { binary } : {}), ...(stateSeed ? { stateSeed } : heldSeed ? { stateSeed: heldSeed } : {}),
    // Clients on the run's own session (docs/codex-attach.md): every Codex session takes the Codex TUI through its front
    // (runner/codex-run-front.ts). A test's stand-in may shorten the hold.
    attach: { asked: askedWords, ...(standIn?.attachGraceMs ? { graceMs: standIn.attachGraceMs } : {}) } });
}

/** What an API-only server says of OpenCode where its operator did not name it (AGENTRUN_SERVE_HARNESSES). Named, it still
 *  runs only from the install its image holds (imageOpenCode). */
export const OPENCODE_OFF = "OpenCode is off on an API-only server (AGENTRUN_API_ONLY): it is not among the harnesses such a server offers. Choose another harness for this agent.";

/** The OpenCode the image holds (harness-install.ts IMAGE_INSTALLS), from the folder the claim's look found holding
 *  (a run's needs.installRoot; none in it, its noImageInstall) or a look taken here. None where the image holds none and this server is not
 *  API-only: it then runs the one beside it, as findOpenCode says. An API-only server runs the image's alone, and refuses
 *  without one; one that can't be used is refused on every server, and no other is run in its place. */
async function imageOpenCode(env: NodeJS.ProcessEnv, apiOnly: boolean, { installRoot: found, noImageInstall }: Pick<AdapterNeeds, "installRoot" | "noImageInstall">): Promise<{ binary: FoundOpenCode; refused(why: string): Error } | undefined> {
  const entry = harnessOf(env, openCodeFacts.id)!.bakes!;
  const pins = await openCodeInstallPins();
  const dir = installDirOf(dataOf(env), openCodeFacts.id);
  const refused = (why?: string) => new HarnessUnavailable((apiOnly ? apiOnlyRefusal(entry, dir, pins, why) : bakeRefusal(entry, dir, pins, why!)).message, "install");
  const look = found !== undefined ? { at: found } : noImageInstall ? undefined : await bakedCheck(entry, pins, env);
  if (look && "why" in look) throw refused(look.why);
  if (!look) {
    if (apiOnly) throw refused();
    return undefined;
  }
  const binary = openCodeIn(look.at);
  // Gone since its look: refused, never handed on as nothing, which would run the OpenCode beside this server.
  if (!binary) throw refused(`it has no binary for ${pins.platform}`);
  return { binary, refused };
}

/** opencode's adapter, from `load` (this server's own, src/harness-opencode; a test gives its own). Its model goes where
 *  its wire's do (providerFor): serve's gateway (AGENT_MODEL_BASE_URL), OpenAI or OpenRouter, on the Responses API,
 *  through the adapter's proxy. */
export async function opencodeOf(env: NodeJS.ProcessEnv, needs: AdapterNeeds, load: () => Promise<typeof import("./harness-opencode/index.js")> = () => import("./harness-opencode/index.js"), npx = startedByNpx()): Promise<AgentAdapter> {
  const apiOnly = needs.apiOnly === true || runtimeFetchRefused(env) || runtimeFetchRefused(process.env);
  if (apiOnly && !namesHarness(env, openCodeFacts.id)) throw new Error(OPENCODE_OFF);
  const image = env[OPENCODE_STANDIN_ENV] && !apiOnly ? undefined : await imageOpenCode(env, apiOnly, needs);
  const opencode = await load();
  // On a login whose OpenCode starts in its jail alone (runner/login-egress.ts), this check doesn't start it either.
  const egress = goPlanOf(env)?.hostLogin?.egress;
  const standIn = env[OPENCODE_STANDIN_ENV] ? (JSON.parse(env[OPENCODE_STANDIN_ENV]) as { command: string; args?: string[]; env?: Record<string, string> }) : undefined;
  if (!standIn) {
    try {
      // Off the event loop, as codexOf checks its binary; the adapter's own check then answers from what this kept.
      await opencode.verifyOpenCodeAsync(image?.binary, undefined, { start: !egress });
    } catch (error) {
      // The image's own, sealed and yet not the pinned build here: in the words of an install that can't be used, which
      // name no path and no line that installs another.
      if (image) throw image.refused(error instanceof opencode.OpenCodePinMismatch ? `its binary is not the pinned build: its ${error.pin.replace("_", " ")} is ${error.found}, not ${error.expected}` : "its binary could not be checked");
      // serve's own line, which installs the adapter with its pinned CLI, in place of the adapter's (the CLI alone).
      const message = (error as Error).message.replace(opencode.OPENCODE_INSTALL, openCodeFacts.install.npmLine);
      throw unavailable(openCodeFacts, Object.assign(new Error(message), { code: (error as { code?: unknown } | null)?.code }), npx, env);
    }
  }
  // The run's system prompt carries the shared date line into the OpenCode session.
  // The id as the provider's endpoint names it (providerFor, as codexOf takes it): OpenRouter's is the whole slug.
  const provider = providerOf(openCodeFacts.wire, env, needs, openCodeFacts.id);
  // Its instructions list each skill by the description its SKILL.md's front matter gives on one LF line, which is all the
  // adapter reads: each SKILL.md goes as servedSkill writes it (its name and description, as a prompt reads them, on one
  // line each), so a CRLF file or a folded description is listed by its own words.
  const skills = needs.skills && servedSkills(needs.skills);
  // A model the route translates onto the wire (an Ollama model): its proxies forward with the route's own fetch, and its
  // window and output ceiling are the route's (routedLimits). On OpenCode Go, billed to the person's plan and never priced
  // here, they are the plan's own (goLimits).
  return opencode.openCodeAdapter({ model: provider.modelId, provider: { origin: provider.origin, credential: provider.credential, ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.gateway ? { gateway: provider.gateway } : {}), ...(provider.go ? { go: provider.go } : {}), ...(egress ? { egress } : {}), ...(provider.refused ? { refused: provider.refused } : {}), ...(provider.planRefused ? { planRefused: provider.planRefused } : {}) }, price: provider.go ? () => null : priceOf({ ...needs, model: provider.priceModel }), log: harnessLog(openCodeFacts.id, env, writeHarnessLine, needs.redact), ...(provider.go ? goLimits(provider.modelId) : routedLimits(provider, needs)), ...(provider.fetch ? { fetch: provider.fetch } : {}), ...(needs.confine ? { confine: needs.confine } : {}), ...(skills?.length ? { skills } : {}), ...(standIn ? { standIn } : image ? { binary: image.binary } : {}) });
}

/** Why `harness` cannot run here, or undefined when it can (its entry's refusal): its package and pins, its provider, and
 *  the adapter's own check of the model `given` names (with none, a model of its wire's vendor: whether it runs here at
 *  all). `atStart`: asked by the start's probe, whose offers hold until a restart, so a reason installing fixes ends
 *  saying to restart AgentRun once it is installed (startReason). `keys`: the model keys any one of which lets it run when
 *  a key is all it lacks (HarnessUnavailable's `keys`): the start's probe keeps them on the offer, for the key rows
 *  (tool-keys.ts). */
export async function harnessRefusal(harness: string, env: NodeJS.ProcessEnv, given: AdapterNeeds | undefined, { atStart = false }: { atStart?: boolean } = {}): Promise<{ reason: string; keys?: readonly string[] } | undefined> {
  const entry = harnessOf(env, harness);
  if (!entry) return { reason: `This server does not run ${harness} yet.` };
  return entry.refusal(env, given, { atStart });
}

/** harnessRefusal's reason alone. */
export async function harnessReason(harness: string, env: NodeJS.ProcessEnv, given: AdapterNeeds | undefined, { atStart = false }: { atStart?: boolean } = {}): Promise<string | undefined> {
  return (await harnessRefusal(harness, env, given, { atStart }))?.reason;
}
