// Codex's own apply_patch, off with the built-ins. Written for AgentRun.
//
// With the built-ins off, code mode (`code_mode_host`) still lists Codex's `apply_patch` as a nested tool of `exec`, though it
// has no environment to run in: every call fails "No usable execution environment is available". Codex 0.164 has no feature
// that removes it (`apply_patch_freeform` is removed); its model catalog's `apply_patch_tool_type` does. So the session's
// machine (host/machine.ts) reads Codex's own bundled catalog from the binary the session runs (`codex debug models --bundled`),
// sets that one field null on every model, keeps it in CODEX_HOME beside the seed and names it in Codex's config
// (`model_catalog_json`, a key an app may not set: config.ts). With the built-ins on, apply_patch runs through the shell and
// stays. It also undoes the defaults Codex would choose for a model AgentRun already ran without them (RAN_UNLISTED).
import { basename } from 'node:path';
import type { MachineSpawn, SessionProcess } from './host/process.js';
import { CODE_MODE_CATALOG } from './versions.js';

/** The catalog's file in `CODEX_HOME`. */
export const MODEL_CATALOG_FILE = 'model-catalog.json';

/** Models people ran here before Codex's catalog listed them. A run with no effort set sent no effort and no verbosity, so
 *  the provider's own applied, and asked for summaries of the thinking (`auto`). The catalog's defaults (low, low, none)
 *  would change those runs, so theirs stay as they were. What a run sets itself is sent as before. */
export const RAN_UNLISTED: ReadonlySet<string> = new Set(['gpt-6.3-astra']);

/** Codex's bundled model catalog with `fields` set on every model and, on those of RAN_UNLISTED, the defaults they ran with
 *  before, every other field as Codex ships it; undefined when the text is not a catalog (an object whose `models` is a
 *  non-empty list of objects, each with a `slug`). */
function edited(bundled: string, fields: Record<string, unknown>): string | undefined {
  let catalog: unknown;
  try {
    catalog = JSON.parse(bundled);
  } catch {
    return undefined;
  }
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(catalog)) return undefined;
  const models = catalog.models;
  if (!Array.isArray(models) || models.length === 0 || !models.every((m) => isObject(m) && typeof m.slug === 'string')) return undefined;
  return JSON.stringify({ ...catalog, models: models.map((m) => ({
    ...m,
    ...fields,
    ...(RAN_UNLISTED.has(m.slug) ? { default_reasoning_level: null, default_verbosity: null, default_reasoning_summary: 'auto' } : {}),
  })) });
}

/** The catalog with `apply_patch_tool_type` null on every model: a hosted run's, with the built-ins off. */
export const withoutApplyPatch = (bundled: string): string | undefined => edited(bundled, { apply_patch_tool_type: null });

/** The catalog with RAN_UNLISTED's defaults alone put back: the terminal session's, which keeps apply_patch. */
export const withDefaultsAsBefore = (bundled: string): string | undefined => edited(bundled, {});

/** The binary a session runs: its command and the arguments before Codex's own. */
export interface CodexCommand {
  command: string;
  args?: readonly string[];
  /** Told when the catalog can't be read. */
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** The catalog each binary gave, once read: one binary, one catalog. */
const read = new Map<string, Uint8Array>();
/** How long `codex debug models --bundled` may take (it takes milliseconds). */
const DUMP_MS = 20_000;

/**
 * What every thread of a built-ins-off session is told, after the agent's own instructions. Codex's own instructions
 * still tell the model to edit with `apply_patch`: its fallback ones, for a model its catalog lacks, as a shell command,
 * and the gpt-5.x ones by name. Here it is neither a tool nor a command, so a model that followed them spent a call
 * and a turn on "apply_patch: command not found" before it wrote the file with the host's tools.
 */
export const NO_APPLY_PATCH =
  "There is no `apply_patch` here: no such tool, and no such command in the shell. Create and edit files with the tools you are given.";

/** A thread's developer instructions: the agent's `instructions`, then NO_APPLY_PATCH unless the built-ins are on (with
 *  them on, apply_patch runs through the shell). */
export function threadInstructions(instructions: string | undefined, builtinsOn: boolean): string | undefined {
  if (builtinsOn) return instructions;
  return instructions ? `${instructions}\n\n${NO_APPLY_PATCH}` : NO_APPLY_PATCH;
}

/** Why the session runs on Codex's own catalog, in words for the run (the machine's notes): `cause`, what went wrong. */
const stillListed = (cause: string) =>
  `Codex's own apply_patch stays listed: its bundled model catalog could not be read (${cause}). It has no environment to run in here, so a call to it fails: edit files with the host's edit and write tools.`;

/**
 * The catalog without apply_patch for `codex`, read once per binary with
 * `spawn` (`codex debug models --bundled`, its CODEX_HOME `dirs.own`, a
 * directory of its own): its `bytes`, or `why` it can't be read, never
 * silence. The session then runs on Codex's own catalog, apply_patch listed;
 * a failure is not remembered, so the next drive tries again.
 */
export async function patchlessCatalog(spawn: (options: MachineSpawn) => SessionProcess | Promise<SessionProcess>, codex: CodexCommand, dirs: { home: string; tmp: string; own: string }, signal?: AbortSignal): Promise<{ bytes: Uint8Array; why?: undefined } | { bytes?: undefined; why: string }> {
  const key = JSON.stringify([codex.command, ...(codex.args ?? [])]);
  const known = read.get(key);
  if (known) return { bytes: known };
  const failed = (cause: string, fields: Record<string, unknown>) => {
    // The run's words (the machine's notes) name the binary by its file name and none of the session's directories: no host
    // path, no CODEX_HOME. The host's log keeps them whole (`fields`).
    const named = [[codex.command, basename(codex.command)], [dirs.own, "its own directory"], [dirs.home, "its home"], [dirs.tmp, "its tmp"]] as const;
    const said = named.filter(([path]) => path.length > 1).sort((a, b) => b[0].length - a[0].length).reduce((text, [path, as]) => text.replaceAll(path, as), cause);
    const why = stillListed(said);
    codex.log?.(`codex: ${why}`, fields);
    return { why };
  };
  let child: SessionProcess;
  try {
    child = await spawn({
      command: codex.command,
      args: [...(codex.args ?? []), 'debug', 'models', '--bundled'],
      cwd: dirs.own,
      ...(signal ? { signal } : {}),
      env: { HOME: dirs.home, CODEX_HOME: dirs.own, TMPDIR: dirs.tmp, NO_COLOR: '1' },
      isolatedCommands: true,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    const error = String((err as Error)?.message ?? err).slice(0, 200);
    return failed(`it did not start: ${error}`, { error });
  }
  child.end();
  const out: string[] = [];
  const reading = (async () => {
    for await (const line of child.lines()) out.push(line);
  })().catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exit = await Promise.race([child.exited, new Promise<undefined>((r) => (timer = setTimeout(r, DUMP_MS, undefined)))]);
  clearTimeout(timer);
  if (!exit) {
    child.kill('SIGKILL');
    await child.exited;
  }
  await reading;
  if (signal?.aborted) throw signal.reason ?? new Error('agentrun-harness-codex: the drive stopped');
  const catalog = exit?.code === 0 ? withoutApplyPatch(out.join('\n')) : undefined;
  if (!catalog) {
    const stderr = child.stderrTail().trim().slice(-300);
    const cause = !exit ? `no answer in ${DUMP_MS / 1000} s` : exit.code === 0 ? 'its answer is not a catalog' : `exit ${exit.code === null ? `signal ${exit.signal}` : `code ${exit.code}`}${stderr ? `: ${stderr.split('\n').at(-1)}` : ''}`;
    return failed(cause, { exit: exit ?? 'none', stderr });
  }
  const bytes = new TextEncoder().encode(catalog);
  read.set(key, bytes);
  return { bytes };
}

/** The catalog id the pinned Codex runs `model` as: the longest one `model` starts with; else, for `<namespace>/<rest>`
 *  (a namespace of letters, digits, `_` and `-`, a rest with no `/`), the longest one `rest` starts with; else none, and
 *  Codex runs it as a model it does not know. Case-sensitive. Probed on the pinned binary (`codex debug prompt-input`
 *  per id), and checked against it on a table of ids by test/own-codemode.test.mjs. */
function catalogIdOf(model: string): string | undefined {
  const longest = (id: string) => Object.keys(CODE_MODE_CATALOG).filter((slug) => id.startsWith(slug)).sort((a, b) => b.length - a.length)[0];
  const whole = longest(model);
  if (whole !== undefined) return whole;
  const slash = model.indexOf('/');
  if (slash < 1) return undefined;
  const rest = model.slice(slash + 1);
  return /^[A-Za-z0-9_-]+$/.test(model.slice(0, slash)) && !rest.includes('/') ? longest(rest) : undefined;
}

/**
 * Whether the pinned Codex runs its own code mode for `model`: its catalog marks the id it finds `model` as
 * `code_mode_only` (CODE_MODE_CATALOG). Then the model calls every tool from a code-mode script (`exec`, run by Codex's
 * code-mode host). On any other model (a classic one, or one the catalog does not list: a gateway's or a route's own id)
 * Codex offers each tool on its own and no code mode at all.
 */
export function codexRunsCodeMode(model: string): boolean {
  const id = catalogIdOf(model);
  return id !== undefined && CODE_MODE_CATALOG[id] === true;
}
