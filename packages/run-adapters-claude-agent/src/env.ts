// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-claude-code/src/env.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
/** The environment passed to the Claude Code subprocess.
 * The launcher uses this map in an empty environment after dropping privileges.
 * The map supplies the VM's program path, the session directories and the chosen model connection or login. */

import { type ClaudeAgentLogin, loginEnv, personHome } from './login.js';
import { loginUser } from './login-user.js';

/** What never reaches a CLI that runs on a person's login from the app's own variables: a model URL, key or token of
 *  any kind, a refresh token or a token's file descriptor among them. A login handed as a token sets its own
 *  CLAUDE_CODE_OAUTH_TOKEN after. */
export const LOGIN_UNSET: readonly string[] = Object.freeze(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']);

/** The `PATH` of the CLI and its commands in the VM: the image's, never the Function's. */
export const VM_PATH = '/usr/local/bin:/usr/bin:/bin';

/** Claude Code's default Bash timeout. */
const BASH_DEFAULT_MS = 120_000;

/** The projects key both sides use (`CLAUDE_CODE_PROJECT_DIR_NAME`): the CLI's transcript is `projects/session/<id>.jsonl` wherever its cwd is. */
export const PROJECT_DIR_NAME = 'session';

export interface DurableEnvOptions {
  /** The session's HOME in the VM (`SessionMachine.dirs.home`). */
  home: string;
  /** The CLI's config dir in the VM (`dirs.config`: its transcript, settings, caches). */
  configDir: string;
  /** TMPDIR in the VM (`dirs.tmp`). */
  tmpDir: string;
  /** The XDG cache in the VM (`dirs.cache`). */
  cacheDir: string;
  /** Where the CLI sends model requests: the VM's model port (`SessionMachine.modelUrl`). None with `login`. */
  baseUrl?: string;
  /**
   * The key the CLI sends (`ANTHROPIC_AUTH_TOKEN`, so `authorization: Bearer
   * <key>`): the attach's model key (`SessionMachine.modelKey`). The relay
   * admits a model request only with it, from the CLI's own process. None with `login`.
   */
  token?: string;
  /**
   * The person's own login the CLI runs on, in place of the model port: the CLI calls Anthropic itself with it, and the
   * environment has no model URL or key at all (login.ts).
   */
  login?: ClaudeAgentLogin;
  /**
   * The person's own login handed as its access token alone (login.ts ClaudeLoginToken, read by the host for this
   * start), in place of the model port and of `login`: the CLI gets it as CLAUDE_CODE_OAUTH_TOKEN, with no refresh token
   * and no login directory (its credentials directories are the session's own), and a 401 never parks it.
   */
  oauthToken?: string;
  /** Only for token tests against the local Messages fake. */
  testBaseUrl?: string;
  /** The platform the CLI runs on, this host's by default. On macOS a CLI on a login runs in the person's home (`HOME`). */
  platform?: NodeJS.Platform;
  /** The model, as the CLI's main and alias models. */
  model: string;
  /** The model for the CLI's small background calls (titles, summaries). Default `model`. */
  smallModel?: string;
  /** The longest a Bash command may run (`BASH_MAX_TIMEOUT_MS`, and its default): `sandbox({ commandTimeoutMs })`. */
  bashTimeoutMs?: number;
  /**
   * The longest of the session's tool descriptions. The CLI cuts an MCP tool's description at 2048 characters unless
   * `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` says more; above that, it's set to this, so the model reads each one whole.
   */
  toolDescriptionMax?: number;
  /**
   * How long the CLI waits on a streamed answer that sends nothing (`CLAUDE_STREAM_IDLE_TIMEOUT_MS`; the CLI's own
   * floor is 5 minutes, its ceiling 30). Unset: the CLI's default, 5 minutes, after which it drops the stream and asks
   * again without streaming.
   */
  streamIdleMs?: number;
  /**
   * The most tokens an MCP tool's result may take (`MAX_MCP_OUTPUT_TOKENS`). Past it the CLI saves the result to a file
   * and tells the model to read it, or cuts a result that holds an image; its default is 25,000.
   */
  mcpOutputTokens?: number;
  /**
   * The model's context window, in tokens: with it, or CLAUDE_WINDOW where that is smaller, the CLI compacts before the
   * window is full (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`). Without it, on a 200K model, the pinned CLI waits for the API's
   * "prompt is too long", which never comes where a turn's results are held to what the window has left.
   */
  contextWindow?: number;
  /** The session has the CLI's own sub-agents: its limits for them, and its background tasks on, which they run as. */
  subagents?: { maxThreads: number; maxDepth: number };
  /**
   * The app's own variables (`sandbox({ env })`, checked there and again at
   * spawn): added under everything above, so none can replace the model
   * port, its key, the paths or the durability flags.
   */
  extra?: Readonly<Record<string, string>>;
}

/** The CLI uses the session's config, temporary and XDG directories. A macOS directory login
 * uses the person's home and login account for Keychain access. The fixed project key gives the
 * transcript the same location across working directories.
 * A session chooses one credential source: the model port, a directory login or a login token.
 * The environment also disables background traffic and CLI features that the transcript mirror
 * does not carry. Disabling git instructions keeps the CLI from running repository-configured
 * git commands when it builds the prompt. */
/** Where the pinned CLI cuts an MCP tool's description by default. */
export const MCP_DESCRIPTION_CUT = 2048;

/** The window the pinned CLI compacts in by itself on a model of a million tokens. It is told so all the same: once a
 *  summary had nothing to summarise yet, the CLI goes on to the model's whole window. */
export const CLAUDE_WINDOW = 400_000;

/** Validate at runner setup and again at the CLI boundary. Only pass a canonical
 *  origin to the CLI, with a numeric loopback address and no user info. */
export function testLoginOrigin(value: string): string {
  if (!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'production') {
    throw new Error('agentrun-harness-claude: a login base URL is for tests only');
  }
  const url = URL.parse(value);
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('agentrun-harness-claude: expected a loopback HTTP origin for the test login');
  }
  return url.origin;
}

export function durableEnv(options: DurableEnvOptions): Record<string, string> {
  const { home, model } = options;
  const small = options.smallModel ?? model;
  const env: Record<string, string> = { ...(options.extra ?? {}) };
  if (options.login && options.oauthToken !== undefined) throw new Error('agentrun-harness-claude: the CLI takes a login by its directories or by its token, not both');
  if (options.login || options.oauthToken !== undefined) {
    // On a login, no model URL, key or token reaches the CLI, the app's own variables included: its login is its only one.
    for (const name of Object.keys(env)) if (LOGIN_UNSET.includes(name)) delete env[name];
  } else if (options.baseUrl === undefined || options.token === undefined) {
    throw new Error('agentrun-harness-claude: the CLI needs its model port and key, or a login');
  }
  // A login by its token: the token alone, its credentials directories the session's own (so no app variable points
  // them at a login), and no wait for a newer token on a 401: the host is asked for one at once (getOAuthToken). It
  // reads no keychain, so its HOME stays the session's on every platform.
  const byToken = options.oauthToken === undefined ? undefined : {
    CLAUDE_CODE_OAUTH_TOKEN: options.oauthToken,
    CLAUDE_CODE_OAUTH_401_WAIT_MS: '0',
    // The pinned SDK adds exactly this marker for the harness's getOAuthToken callback.
    CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH: '1',
    CLAUDE_SECURESTORAGE_CONFIG_DIR: options.configDir,
    ANTHROPIC_CONFIG_DIR: `${home}/.config/anthropic`,
  };
  if (options.testBaseUrl !== undefined) {
    if (!byToken) throw new Error('agentrun-harness-claude: a test base URL requires a login token');
    env.ANTHROPIC_BASE_URL = testLoginOrigin(options.testBaseUrl);
  }
  const platform = options.platform ?? process.platform;
  Object.assign(env, {
    PATH: VM_PATH,
    // On macOS the CLI on a login reads its tokens from the login keychain, which is under the person's home: in the
    // session's it finds none and reads signed out. Its config, XDG and temporary dirs stay the session's.
    HOME: options.login && platform === 'darwin' ? personHome(options.login) : home,
    // On a login, the user it is the login of: on macOS the CLI names the Keychain item's account by USER, and with
    // none it reads the account "unknown", not the one the sign-in saved the tokens under (login-user.ts loginUser).
    ...(options.login ? loginUser() : {}),
    TMPDIR: options.tmpDir,
    CLAUDE_CONFIG_DIR: options.configDir,
    CLAUDE_CODE_PROJECT_DIR_NAME: PROJECT_DIR_NAME,
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_CACHE_HOME: options.cacheDir,
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_STATE_HOME: `${home}/.local/state`,
    ...(byToken ?? (options.login ? loginEnv(options.login, platform) : { ANTHROPIC_BASE_URL: options.baseUrl, ANTHROPIC_AUTH_TOKEN: options.token, CLAUDE_SECURESTORAGE_CONFIG_DIR: options.configDir })),
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: small,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    // The SDK sets this itself when it is missing. Given here, so the spawn check still admits only the harness's values.
    BUN_ENABLE_CRASH_REPORTING: '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    ...(options.subagents
      ? { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(options.subagents.maxThreads), CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: String(options.subagents.maxDepth) }
      : { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' }),
    CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND: '1',
    CLAUDE_CODE_DISABLE_MCP_TASKS: '1',
    CLAUDE_CODE_DISABLE_CRON: '1',
    // On by default in the pinned CLI: it asks for progress updates in place of the model's own thinking summary.
    CLAUDE_CODE_THINKING_DISPLAY_UPDATES: '0',
    CLAUDE_CODE_DISABLE_WORKFLOWS: '1',
    CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'agentrun-claude-agent',
  });
  if (options.toolDescriptionMax !== undefined && options.toolDescriptionMax > MCP_DESCRIPTION_CUT) env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH = String(options.toolDescriptionMax);
  if (options.streamIdleMs !== undefined) env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = String(Math.max(1, Math.floor(options.streamIdleMs)));
  if (options.mcpOutputTokens !== undefined) env.MAX_MCP_OUTPUT_TOKENS = String(Math.max(1, Math.floor(options.mcpOutputTokens)));
  if (options.contextWindow !== undefined) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Math.max(1, Math.floor(Math.min(options.contextWindow, CLAUDE_WINDOW))));
  // A run's cap may have to hold a request's whole output before it is sent: at the CLI's own 128K for this model, a small
  // balance could not start a run. Held at 32K, unless the app sets its own.
  if (/\bclaude-opus-5[.-]6\b/.test(model)) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ??= '32000';
  if (options.bashTimeoutMs !== undefined) {
    const max = Math.max(1_000, Math.floor(options.bashTimeoutMs));
    env.BASH_MAX_TIMEOUT_MS = String(max);
    // The CLI's own default (2 min), unless the cap is lower.
    env.BASH_DEFAULT_TIMEOUT_MS = String(Math.min(BASH_DEFAULT_MS, max));
  }
  return env;
}

/**
 * A Gateway model id (`anthropic/claude-sonnet-5.5`) as the native id the
 * CLI knows (`claude-sonnet-5-5`). The Gateway accepts both; with a Gateway
 * id the CLI logs `unrecognized_model` and does not know the model's limits.
 * Ids that are not Anthropic Gateway ids come back unchanged.
 */
export function nativeModelId(model: string): string {
  const m = /^anthropic\/(claude-[a-z]+-[0-9.]+)$/.exec(model);
  return m ? m[1]!.replace(/\./g, '-') : model;
}
