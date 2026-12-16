// EXPERIMENTAL (codex-front.ts): what a TUI may ask of a pane's Codex app-server. app-server runs on the runner, as the
// runner's user, and many of its methods act where it runs: they read or write the runner's files, run commands there,
// change its config, or reach accounts and plugins. Only the run's computer is the TUI's. So the front is
// deny-by-default: a request whose method is not named here is refused, and the requests that are offered are screened
// first. A method's params are kept field by field, so a field Codex adds later is dropped until it is named here too.
//
// Each offered method is one of:
// - pass: it names nothing on the runner (a thread's id, a list's page), so it goes as it is;
// - pinned: it names a folder or a config key, and goes only with the box's folder and the keys a TUI sets for its own view;
// - screened: a thread's start, resume or fork, and a turn's start or steer, rebuilt from the fields kept below;
// - front: the front answers it itself, from the box (codex-front.ts: `thread/shellCommand`, `command/exec`).
//
// The pinned app-server's whole request list, and the fields of each method offered here, are kept with the tests
// (codex-app-server-methods.json). A test fails when the pinned Codex moves without them, so a Codex bump can't add a
// method or a field that reaches the runner without someone reading this file again.
import { posix } from "node:path";

/** A refusal, as JSON-RPC says one. */
export type Refusal = { readonly code: number; readonly message: string };
/** What the front does with a request: send it on with these params (and what was dropped from them), or refuse it. */
export type Screened = { readonly params: unknown; readonly dropped?: readonly string[] } | { readonly refuse: Refusal };

export type ScreenContext = {
  /** The bare model id Codex must use to select the run's tools. */
  readonly model?: string;
  /** The box's folder: the one folder a thread or a turn may name (the session's `/workspace`). */
  readonly root: string;
  /** Codex's home on the runner: a skill under its `skills/` (Codex's own) may be named, and a thread's rollout under its `sessions/`. */
  readonly home?: string;
};

type Rule = "pass" | "front" | ((params: Record<string, unknown>, ctx: ScreenContext) => Screened);

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/** `path` normalized and inside `dir` (or `dir` itself). */
function inside(path: unknown, dir: string | undefined): path is string {
  if (typeof path !== "string" || !dir || !path.startsWith("/")) return false;
  const p = posix.normalize(path);
  const d = posix.normalize(dir).replace(/\/+$/, "");
  return p === d || p.startsWith(`${d}/`);
}
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

const keep = (params: Record<string, unknown>, fields: readonly string[], dropped: string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (fields.includes(key)) out[key] = value;
    else if (value !== null && value !== undefined) dropped.push(key);
  }
  return out;
};

/** A config key a TUI may set, with this value: the model's settings, a feature turned off, the TUI's own view. Notify,
 *  hooks, MCP servers, providers, instructions files, shells and every other key are the session's (codex-attach.ts). */
export function configKeyAllowed(key: string, value: unknown): boolean {
  if (/^features\.[A-Za-z0-9_.]+$/.test(key)) return value === false;
  if (["model", "model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "personality", "service_tier"].includes(key)) return value === null || typeof value === "string";
  // The TUI's own view: notices it showed, its theme and status line. None of them names a command or a file.
  if (/^notice\.[A-Za-z0-9_.-]+$/.test(key)) return value === null || ["string", "number", "boolean"].includes(typeof value);
  if (["tui.theme", "tui.status_line", "tui.terminal_title", "tui.animations", "tui.show_tooltips"].includes(key)) {
    return value === null || ["string", "number", "boolean"].includes(typeof value) || (Array.isArray(value) && value.every((v) => typeof v === "string"));
  }
  return false;
}

/** A config object (dotted keys, nested tables, or both) as its leaves: `{features: {x: false}}` is `features.x`. An empty
 *  table is a leaf of its own (it would replace the session's table with nothing). */
function leaves(prefix: string, value: unknown, out: [string, unknown][]): void {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
    for (const [key, inner] of Object.entries(value)) leaves(prefix ? `${prefix}.${key}` : key, inner, out);
  } else out.push([prefix, value]);
}

/** A thread's config overrides with only the allowed keys; the rest are dropped (a TUI sends some it has no need of). */
function threadConfig(config: unknown, dropped: string[]): Record<string, unknown> | undefined {
  if (!config || typeof config !== "object" || Array.isArray(config)) return undefined;
  const all: [string, unknown][] = [];
  for (const [key, value] of Object.entries(config)) leaves(key, value, all);
  const out: Record<string, unknown> = {};
  for (const [key, value] of all) {
    if (configKeyAllowed(key, value)) out[key] = value;
    else dropped.push(`config.${key}`);
  }
  return out;
}

/** A thread's folder: the box's folder or one inside it, else the box's folder. */
const folder = (cwd: unknown, ctx: ScreenContext, dropped: string[]): string => {
  if (inside(cwd, ctx.root)) return posix.normalize(cwd);
  if (cwd !== null && cwd !== undefined) dropped.push(`cwd ${quoted(cwd, 120)}`);
  return ctx.root;
};

/** The fields of a thread's start, resume or fork that a TUI may set. None names a runner file, a provider, an environment
 *  or a command; `config`, `cwd`, `runtimeWorkspaceRoots`, `modelProvider` and `path` are screened. */
const THREAD_FIELDS = ["threadId", "model", "modelProvider", "cwd", "runtimeWorkspaceRoots", "approvalPolicy", "approvalsReviewer", "sandbox", "permissions", "config", "baseInstructions", "developerInstructions", "personality", "serviceTier", "serviceName", "ephemeral", "threadSource", "sessionStartSource", "historyMode", "experimentalRawEvents", "excludeTurns", "initialTurnsPage", "beforeTurnId", "lastTurnId", "attachToSource", "deferGoalContinuation", "path"];

function thread(method: string): (params: Record<string, unknown>, ctx: ScreenContext) => Screened {
  return (params, ctx) => {
    const dropped: string[] = [];
    const out = keep(params, THREAD_FIELDS.filter((f) => method !== "thread/start" || f !== "path"), dropped);
    // A resume or fork can otherwise inherit the saved thread's model even when the TUI omits it.
    if (ctx.model) out.model = ctx.model;
    out.cwd = folder(params.cwd, ctx, dropped);
    if ("config" in out) {
      const config = threadConfig(out.config, dropped);
      if (ctx.model && config && "model" in config) config.model = ctx.model;
      if (config === undefined) delete out.config;
      else out.config = config;
    }
    if ("modelProvider" in out && out.modelProvider !== null && out.modelProvider !== "agentrun") {
      dropped.push(`modelProvider ${quoted(out.modelProvider, 60)}`);
      delete out.modelProvider;
    }
    if (Array.isArray(out.runtimeWorkspaceRoots)) {
      const roots = out.runtimeWorkspaceRoots.filter((root) => inside(root, ctx.root));
      if (roots.length !== out.runtimeWorkspaceRoots.length) dropped.push("runtimeWorkspaceRoots outside the box's folder");
      out.runtimeWorkspaceRoots = roots;
    } else if ("runtimeWorkspaceRoots" in out && out.runtimeWorkspaceRoots !== null) delete out.runtimeWorkspaceRoots;
    // A thread's rollout by its path: only one of this session's own threads (Codex's home, sessions/).
    if ("path" in out && out.path !== null && !inside(out.path, ctx.home ? posix.join(ctx.home, "sessions") : undefined)) {
      dropped.push("path outside the session's threads");
      delete out.path;
    }
    return { params: out, dropped };
  };
}

/** A value as a reason quotes it, at most `max` characters: what a TUI sent may be anything JSON holds, or nothing at all
 *  (an item with no `path`), which JSON.stringify gives back as undefined. */
function quoted(value: unknown, max: number): string {
  return (JSON.stringify(value) ?? String(value)).slice(0, max);
}

/** A turn's input: text, an image or audio by its data, URL or uploaded file, or a skill or mention that names the box's folder, Codex's own skills, or
 *  an app or plugin by its URL. An image or audio by its path is read by app-server where it runs, on the runner: refused. */
function input(items: unknown, ctx: ScreenContext): Refusal | undefined {
  if (items === undefined || items === null) return undefined;
  if (!Array.isArray(items)) return { code: INVALID_PARAMS, message: "agentrun: a turn's input is a list" };
  for (const one of items as unknown[]) {
    if (!one || typeof one !== "object" || Array.isArray(one)) return { code: INVALID_PARAMS, message: "agentrun: each item of a turn's input is an object" };
    const item = one as Record<string, unknown>;
    const type = item.type;
    if (type === "text") continue;
    if (type === "image" || type === "audio") {
      if (typeof item.fileId === "string" || (typeof item.url === "string" && /^(data:|https?:\/\/)/i.test(item.url))) continue;
      return { code: INVALID_PARAMS, message: `agentrun: an ${type} in a pane's turn is sent by its data, an https URL or an uploaded file's id` };
    }
    if (type === "skill" || type === "mention") {
      const path = item.path;
      if (typeof path === "string" && (URL_SCHEME.test(path) || inside(path, ctx.root) || (type === "skill" && inside(path, ctx.home ? posix.join(ctx.home, "skills") : undefined)))) continue;
      return { code: INVALID_PARAMS, message: `agentrun: a ${type} in a pane's turn names a file in the sandbox's ${ctx.root}, not ${quoted(path, 120)}` };
    }
    if (type === "localImage" || type === "localAudio") {
      return { code: INVALID_PARAMS, message: `agentrun: a ${type} names a file where Codex runs, not in the sandbox: attach it by its data, or put it in ${ctx.root} and name it` };
    }
    return { code: INVALID_PARAMS, message: `agentrun: a pane's turn takes no ${quoted(type, 60)} input` };
  }
  return undefined;
}

/** A value with every list of roots in it (`writableRoots`, `readableRoots`, ...) cut to the box's folder. */
function boxRoots(value: unknown, ctx: ScreenContext, dropped: string[], key = ""): unknown {
  if (Array.isArray(value)) {
    if (!/roots$/i.test(key)) return value.map((v) => boxRoots(v, ctx, dropped));
    const kept = value.filter((root) => inside(root, ctx.root));
    if (kept.length !== value.length) dropped.push(`${key} outside the box's folder`);
    return kept;
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, boxRoots(v, ctx, dropped, k)]));
  return value;
}

const TURN_FIELDS = ["threadId", "input", "clientUserMessageId", "cwd", "approvalPolicy", "approvalsReviewer", "sandboxPolicy", "permissions", "model", "effort", "summary", "personality", "serviceTier", "serviceTierForTurn", "outputSchema", "collaborationMode", "parentTurnId", "rootTurnId", "turnTrigger", "responsesapiClientMetadata", "responsesapiClientMetadataPatch", "additionalContext", "disabledPluginIds", "toolOutput", "runtimeWorkspaceRoots"];
const STEER_FIELDS = ["threadId", "input", "clientUserMessageId", "expectedTurnId", "additionalContext", "responsesapiClientMetadata", "responsesapiClientMetadataPatch"];

function turn(fields: readonly string[]): (params: Record<string, unknown>, ctx: ScreenContext) => Screened {
  return (params, ctx) => {
    const refused = input(params.input, ctx);
    if (refused) return { refuse: refused };
    const dropped: string[] = [];
    const out = keep(params, fields, dropped);
    if (ctx.model && fields.includes("model")) {
      out.model = ctx.model;
      const mode = out.collaborationMode as { settings?: Record<string, unknown> } | null | undefined;
      if (mode != null) {
        if (!mode.settings || typeof mode.settings !== "object" || Array.isArray(mode.settings)) {
          return { refuse: { code: INVALID_PARAMS, message: "agentrun: collaborationMode needs a settings object" } };
        }
        out.collaborationMode = { ...mode, settings: { ...mode.settings, model: ctx.model } };
      }
    }
    // A turn's folder, when it names one, as a thread's; a sandbox policy's roots, only the box's.
    if (out.cwd !== undefined && out.cwd !== null) out.cwd = folder(out.cwd, ctx, dropped);
    if (out.sandboxPolicy && typeof out.sandboxPolicy === "object") out.sandboxPolicy = boxRoots(out.sandboxPolicy, ctx, dropped);
    if (Array.isArray(out.runtimeWorkspaceRoots)) out.runtimeWorkspaceRoots = out.runtimeWorkspaceRoots.filter((root) => inside(root, ctx.root));
    else delete out.runtimeWorkspaceRoots;
    return { params: out, dropped };
  };
}

/** A list method's folders: the box's folder, whatever the TUI named (its own folder, on the person's machine). */
const folders = (field: string, fields: readonly string[]) => (params: Record<string, unknown>, ctx: ScreenContext): Screened => {
  const dropped: string[] = [];
  const out = keep(params, fields, dropped);
  out[field] = [ctx.root];
  return { params: out, dropped };
};

/** A config write of the TUI's own settings (/model, its effort, a notice it showed), to the session's own config file. */
function configWrite(edits: { keyPath?: unknown; value?: unknown }[], filePath: unknown, model?: string): Refusal | undefined {
  if (filePath !== undefined && filePath !== null) return { code: INVALID_PARAMS, message: "agentrun: a pane's config is written to the session's own file: no filePath" };
  for (const edit of edits) {
    if (typeof edit?.keyPath !== "string" || !edit.keyPath) return { code: INVALID_PARAMS, message: "agentrun: a config write names its key" };
    const all: [string, unknown][] = [];
    leaves(edit.keyPath, edit.value, all);
    if (model && all.some(([key, value]) => key === "model" && value !== model)) {
      return { code: INVALID_PARAMS, message: "agentrun: the pane uses the model configured for this run" };
    }
    const bad = all.find(([key, value]) => !configKeyAllowed(key, value));
    if (bad) return { code: INVALID_PARAMS, message: `agentrun: a pane's config key ${quoted(bad[0], 120)} is the session's own; a TUI may set the model's settings, turn a feature off, and set its own view` };
  }
  return undefined;
}

/** The methods a TUI is offered. Every other app-server method is refused. */
export const PANE_METHODS: Readonly<Record<string, Rule>> = {
  initialize: "pass",
  "account/read": "pass",
  "account/rateLimits/read": "pass",
  "account/bedrock/checkGovCloudRequirements": "pass",
  "configRequirements/read": "pass",
  "collaborationMode/list": "pass",
  "model/list": "pass",
  "experimentalFeature/list": "pass",
  "permissionProfile/list": "pass",
  "mcpServerStatus/list": "pass",
  "thread/list": "pass",
  "thread/loaded/list": "pass",
  "thread/read": "pass",
  "thread/search": "pass",
  "thread/search/cancel": "pass",
  "thread/turns/list": "pass",
  "thread/items/list": "pass",
  "thread/name/set": "pass",
  "thread/readState/update": "pass",
  "thread/unsubscribe": "pass",
  "thread/archive": "pass",
  "thread/unarchive": "pass",
  "thread/compact/start": "pass",
  "thread/backgroundTerminals/list": "pass",
  "thread/backgroundTerminals/clean": "pass",
  "thread/backgroundTerminals/terminate": "pass",
  "turn/interrupt": "pass",
  "config/read": (params, ctx) => ({ params: { includeLayers: params.includeLayers === true, cwd: ctx.root } }),
  "hooks/list": folders("cwds", ["cwds", "threadId"]),
  "plugin/installed": folders("cwds", ["cwds"]),
  "skills/list": folders("cwds", ["cwds", "forceReload"]),
  "config/batchWrite": (params, ctx) => {
    const refused = configWrite(Array.isArray(params.edits) ? params.edits : [{}], params.filePath, ctx.model);
    return refused ? { refuse: refused } : { params: { edits: params.edits, filePath: null, expectedVersion: params.expectedVersion ?? null, reloadUserConfig: params.reloadUserConfig === true } };
  },
  "config/value/write": (params, ctx) => {
    const refused = configWrite([{ keyPath: params.keyPath, value: params.value }], params.filePath, ctx.model);
    return refused ? { refuse: refused } : { params: { keyPath: params.keyPath, value: params.value, mergeStrategy: params.mergeStrategy, filePath: null, expectedVersion: params.expectedVersion ?? null } };
  },
  "thread/start": thread("thread/start"),
  "thread/resume": thread("thread/resume"),
  "thread/fork": thread("thread/fork"),
  "turn/start": turn(TURN_FIELDS),
  "turn/steer": turn(STEER_FIELDS),
  "thread/shellCommand": "front",
  "command/exec": "front",
};

/** The client notifications app-server is sent. Any other is dropped. */
export const PANE_NOTIFICATIONS: readonly string[] = ["initialized"];

/** A TUI's request, as the front sends it on: its params screened, or refused with the reason. A method handled by the
 *  front itself is `front`. */
export function screen(method: string, params: unknown, ctx: ScreenContext): Screened | "front" {
  const rule = Object.hasOwn(PANE_METHODS, method) ? PANE_METHODS[method] : undefined;
  if (!rule) return { refuse: { code: METHOD_NOT_FOUND, message: `agentrun: ${method.slice(0, 80)} is not offered in an AgentRun pane` } };
  if (rule === "front") return "front";
  if (rule === "pass") return { params };
  if (params !== undefined && params !== null && (typeof params !== "object" || Array.isArray(params))) return { refuse: { code: INVALID_PARAMS, message: `agentrun: ${method} takes an object` } };
  return rule((params ?? {}) as Record<string, unknown>, ctx);
}
