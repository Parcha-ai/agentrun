// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-codex/src/config.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
/**
 * The `config.toml` a session's `CODEX_HOME` gets: the model and its
 * provider (the session's model proxy), and Codex's built-in tools and side
 * features turned off.
 */

import { summariseAt } from '@parcha/agentrun-kernel/process';

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };

/**
 * Codex features turned off (`codex features list`). With these off, a
 * classic model is offered only the harness's dynamic tools and
 * `request_user_input` (which Codex itself answers "unavailable in Default
 * mode"): no shell, no `apply_patch`, no images, no web, no sub-agents. A
 * code-mode model (luna) is offered code mode's `exec` and `wait`; see
 * `code_mode_host`. The rest are side features that would download plugins,
 * call chatgpt.com or start a daemon.
 */
export const BUILTINS_OFF: Record<string, boolean> = {
  // The shell's gate: with it off no shell tool is offered, unified exec's included.
  shell_tool: false,
  // Not a gate in the pinned Codex, which turns unified exec back on whatever config.toml says (codex-rs
  // managed_features.rs, normalize_candidate); kept off here in case a later release honours it.
  unified_exec: false,
  view_image: false,
  image_generation: false,
  multi_agent: false,
  goals: false,
  sleep_tool: false,
  browser_use: false,
  browser_use_external: false,
  computer_use: false,
  in_app_browser: false,
  // Code mode's JavaScript runtime (no Node, no file system, no network): the only way a code-mode model such as luna
  // calls a tool. Its nested tools are the dynamic tools plus Codex's own MCP resource readers, which run nothing here
  // (read-only, approvals declined, no MCP server); its sub-agent tools are removed by agents.enabled, its apply_patch by
  // the harness's model catalog (catalog.ts).
  code_mode_host: true,
  tool_suggest: false,
  skill_search: false,
  skill_mcp_dependency_install: false,
  tool_call_mcp_elicitation: false,
  realtime_conversation: false,
  workspace_dependencies: false,
  worktrees: false,
  hooks: false,
  plugins: false,
  remote_plugin: false,
  apps: false,
  shell_snapshot: false,
  daemon_auto_start: false,
  // A shell or sub-command path Codex would approve per sub-command (an `approvalId` the drive declines), and the git undo snapshots app-server took itself (outside bwrap): off, though 0.160 has these off or removed already.
  shell_zsh_fork: false,
  unified_exec_zsh_fork: false,
  undo: false,
  // On by default since 0.176: the skills list Codex shows its model would lose every description.
  omit_skill_descriptions: false,
  // On by default since 0.180: Codex would ask an outside address which of its features to switch on (app-server once it is signed in, its other commands without a sign-in too).
  statsig_gates: false,
};

/**
 * The features on top of `BUILTINS_OFF` with the built-ins on: the shell
 * (unified exec: `exec_command`, `write_stdin`; `apply_patch` runs through
 * it) and `view_image`. Sub-agents, goals, images, the browser and plugins
 * stay off: their state is not in the rollout, or they reach outside.
 */
export const BUILTINS_ON: Record<string, boolean> = {
  ...BUILTINS_OFF,
  shell_tool: true,
  unified_exec: true,
  view_image: true,
};

/** The share of its window at which Codex 0.180 summarises a conversation by itself (`model_auto_compact_token_limit` unset). */
export const CODEX_SUMMARY_SHARE = 0.9;

/** `model_auto_compact_token_limit` for a window of `contextWindow` (the kernel's summariseAt): set where Codex's own point
 *  lies past the last result a turn may hand it, which is every window under 163,840 tokens. Undefined: Codex's own. */
export const codexSummaryLimit = (contextWindow: number): number | undefined => summariseAt(contextWindow, contextWindow * CODEX_SUMMARY_SHARE);

export interface CodexConfigOptions {
  model: string;
  /** The Responses API base URL (`…/v1`): the VM's model port, relayed to the driver's gateway handler. */
  baseUrl: string;
  /** The env var holding the provider key (a placeholder: the driver adds the credential). */
  envKey: string;
  /** Gateway model ids are unknown to Codex, so its context window must be given. */
  contextWindow: number;
  /**
   * The thread's working directory (`/workspace`): marked untrusted, so a
   * project config the model plants there (`.codex/config.toml`, a trust
   * entry) is never loaded.
   */
  cwd?: string;
  /**
   * `sandbox({ env })`: set for the model's commands too
   * (`shell_environment_policy.set`; `inherit = "core"` passes them nothing
   * else), less any name the policy excludes.
   */
  commandEnv?: Readonly<Record<string, string>>;
  /** How long Codex waits on a streamed answer that sends nothing (`stream_idle_timeout_ms` on its provider). Absent:
   *  Codex's own limit, five minutes. A host sets it for a model on its own machine (LOCAL_STREAM_IDLE_MS). */
  streamIdleMs?: number;
  /** Codex's own sub-agents on (V2, with the host's tools in each and a finished one waking its parent), `maxThreads` of
   *  them at once at most; absent, off. How deep they go is Codex's: V2 has no depth setting. */
  subagents?: SubagentsOption;
  /** Merged over the generated config, last. Its `model_auto_compact_token_limit` can only lower the harness's. */
  extra?: Record<string, TomlValue>;
}

/** Codex commands inherit the core shell environment. The harness also passes explicitly
 * configured command variables after applying the same exclusion patterns.
 * Patterns match case-insensitively, excluding HARNESS_* names and names containing TOKEN. */
export const SHELL_ENVIRONMENT_POLICY: Readonly<{ inherit: 'core'; exclude: readonly string[] }> = Object.freeze({ inherit: 'core', exclude: Object.freeze(['HARNESS_*', '*TOKEN*']) });

/** Whether `name` matches one of the policy's `exclude` patterns (`*` globs, case-insensitive, as Codex matches them). */
export function excludedName(name: string): boolean {
  return SHELL_ENVIRONMENT_POLICY.exclude.some((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'i').test(name));
}

/** Codex's own sub-agents in a session. `maxThreads`: the most running at once (Codex's own default when absent). */
export interface SubagentsOption {
  readonly maxThreads?: number;
}

/** Codex's own words for a session that may start sub-agents by its own judgement, as 0.180 sends them at its `ultra` effort.
 *  At any other effort Codex tells its model to start none unless the user asks. */
export const DELEGATES_BY_JUDGEMENT = `Proactive multi-agent delegation is active. Any earlier developer instruction requiring an explicit user request before spawning sub-agents no longer applies. This mode remains active until a later multi-agent mode developer message changes it. User requests override this hint.

If at any point you can parallelize work by delegating tasks to another agent (no matter if you are root or subagent), you should do so using collaboration tools if it could save time or improve quality.`;

/** What Codex 0.180 needs for its sub-agents to have the host's tools, to wake the parent they finish under, and to be started
 *  when the work calls for it, at any effort (`multi_agent_mode_hint_text` takes the place of its effort's rule). */
const SUBAGENTS_ON = Object.freeze({ multi_agent_v2: Object.freeze({ enabled: true, multi_agent_mode_hint_text: DELEGATES_BY_JUDGEMENT }), multi_agent_v2_dynamic_tools: true, wake_on_agent_messages: true });

export function codexConfig(options: CodexConfigOptions): Record<string, TomlValue> {
  const commandEnv = options.commandEnv ? Object.fromEntries(Object.entries(options.commandEnv).filter(([k]) => !excludedName(k))) : undefined;
  const base: Record<string, TomlValue> = {
    model: options.model,
    model_provider: 'gateway',
    model_context_window: options.contextWindow,
    sandbox_mode: 'read-only',
    web_search: 'disabled',
    check_for_update_on_startup: false,
    shell_environment_policy: {
      inherit: SHELL_ENVIRONMENT_POLICY.inherit,
      exclude: [...SHELL_ENVIRONMENT_POLICY.exclude],
      ...(commandEnv && Object.keys(commandEnv).length ? { set: commandEnv } : {}),
    },
    model_providers: {
      gateway: {
        name: 'AgentRun model proxy',
        base_url: options.baseUrl,
        env_key: options.envKey,
        wire_api: 'responses',
        supports_websockets: false,
        ...(options.streamIdleMs !== undefined ? { stream_idle_timeout_ms: Math.max(1, Math.floor(options.streamIdleMs)) } : {}),
      },
    },
    ...(options.cwd ? { projects: { [options.cwd]: { trust_level: 'untrusted' } } } : {}),
    features: { ...BUILTINS_OFF, ...(options.subagents ? SUBAGENTS_ON : {}) },
    analytics: { enabled: false },
    // No sub-agents. `multi_agent = false` turns off only V1, and a model Codex's catalog marks V2 (luna, sol) still gets V2's
    // collaboration tools and a developer message saying it can spawn sub-agents: `enabled = false` turns off both.
    agents: options.subagents ? { enabled: true, ...(options.subagents.maxThreads !== undefined ? { max_concurrent_threads_per_session: options.subagents.maxThreads } : {}) } : { enabled: false, max_depth: 0 },
  };
  const config = merge(base, options.extra ?? {});
  const summaryLimit = codexSummaryLimit(options.contextWindow);
  const asked = config.model_auto_compact_token_limit;
  if (summaryLimit !== undefined && !(typeof asked === 'number' && asked > 0 && asked < summaryLimit)) config.model_auto_compact_token_limit = summaryLimit;
  return config;
}

/** The harness reserves configuration keys that control where code runs or where data goes.
 * They cover the sandbox, approval and trust rules, command environment, model and its provider,
 * built-in features, MCP, notifications and web search. They also protect the binary, shell,
 * permission profiles, telemetry destination, history, snapshots and the model catalog.
 * The key check applies to both exact keys and reserved dotted suffixes. */
export const RESERVED_CONFIG_KEYS: readonly string[] = Object.freeze([
  'model',
  'model_catalog_json',
  'model_provider',
  'model_providers',
  'base_url',
  'env_key',
  'sandbox_mode',
  'sandbox_workspace_write',
  'approval_policy',
  'shell_environment_policy',
  'projects',
  'profile',
  'profiles',
  'mcp_servers',
  'notify',
  'features',
  'web_search',
  'tools.web_search',
  'default_permissions',
  'permissions',
  'ghost_snapshot',
  'otel',
  'chatgpt_base_url',
  'history',
  'project_root_markers',
  'allow_symlinked_codex_home',
  'agents',
]);

/** Key suffixes reserved at any depth: a binary, a file or a directory Codex would use (`codex_linux_sandbox_exe`, `zsh_path`, `model_instructions_file`, `experimental_compact_prompt_file`, `sqlite_home`, `log_dir`, ...). */
export const RESERVED_CONFIG_SUFFIXES: readonly string[] = Object.freeze(['_exe', '_path', '_file', '_home', '_dir']);

/** Throw a `TypeError` naming the first key of `config` the harness reserves (a dotted key is a nested table's: `tools.web_search`). */
export function checkConfig(config: Record<string, TomlValue> | undefined): void {
  if (config === undefined) return;
  if (!isTable(config)) throw new TypeError('agentrun-harness-codex: config must be an object of config.toml settings');
  const check = (table: Record<string, TomlValue>, prefix: string) => {
    for (const [k, v] of Object.entries(table)) {
      const path = `${prefix}${k}`;
      // A dotted key in one string (`"tools.web_search"`) is the same setting as the nested one.
      const last = path.slice(path.lastIndexOf('.') + 1);
      if (RESERVED_CONFIG_KEYS.includes(path) || RESERVED_CONFIG_KEYS.some((r) => path.startsWith(`${r}.`)) || RESERVED_CONFIG_SUFFIXES.some((x) => last.endsWith(x))) {
        throw new TypeError(`agentrun-harness-codex: config.${path} is set by the harness (docs/workspaces.md §3.3: ${RESERVED_CONFIG_KEYS.join(', ')} and any key ending ${RESERVED_CONFIG_SUFFIXES.join(', ')} are reserved)`);
      }
      if (isTable(v)) check(v, `${path}.`);
    }
  };
  check(config, '');
}

function merge(a: Record<string, TomlValue>, b: Record<string, TomlValue>): Record<string, TomlValue> {
  const out: Record<string, TomlValue> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    out[k] = isTable(prev) && isTable(v) ? merge(prev, v) : v;
  }
  return out;
}

const isTable = (v: TomlValue | undefined): v is Record<string, TomlValue> => !!v && typeof v === 'object' && !Array.isArray(v);

/** TOML text for a config object: plain values first, then one `[table]` per nested object. */
export function toToml(config: Record<string, TomlValue>, prefix: string[] = []): string {
  const plain: string[] = [];
  const tables: string[] = [];
  for (const [k, v] of Object.entries(config)) {
    if (isTable(v)) tables.push(toToml(v, [...prefix, k]));
    else plain.push(`${key(k)} = ${value(v)}`);
  }
  const head = prefix.length && plain.length ? `[${prefix.map(key).join('.')}]\n` : '';
  return [plain.length ? `${head}${plain.join('\n')}\n` : '', ...tables].filter(Boolean).join('\n');
}

const key = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

function value(v: TomlValue): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError(`agentrun-harness-codex: not a TOML number: ${v}`);
    return String(v);
  }
  if (typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(value).join(', ')}]`;
  return `{ ${Object.entries(v)
    .map(([k, x]) => `${key(k)} = ${value(x)}`)
    .join(', ')} }`;
}
