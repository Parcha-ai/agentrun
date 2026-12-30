// A run's GitHub token from its operator (RunCreate `github: "operator"`, githuboperator/1). A hosting operator holds each
// user's GitHub App connection and mints installation tokens itself: it hands AgentRun no App key, and AgentRun hands it
// no compute provider key. Before a shell command of such a run, the run's token is asked of the operator's launch hook
// (learning-judge.ts `github_token`, signed as every hook ask is) and handed to that one command in its environment:
//   - GH_TOKEN, GH_PROMPT_DISABLED=1 and GIT_TERMINAL_PROMPT=0, so `gh` reads the token and neither gh nor git prompts;
//   - git's credential helper for https://github.com, given as command-line config (GIT_CONFIG_COUNT and its KEY_n and
//     VALUE_n), appended after any entries already in the command's environment: first an empty helper, which drops
//     every helper an image or a config file set for that host, then one that answers `get` with the token from
//     $GH_TOKEN, so `git push` and `git fetch` over https work with nothing written anywhere;
//   - GIT_AUTHOR_NAME/EMAIL and GIT_COMMITTER_NAME/EMAIL naming the GitHub App the token belongs to (`<slug>[bot]` at
//     its users.noreply.github.com address), each only where the command's environment does not set it already. The App
//     is asked of GitHub with the claim's first token (GraphQL `viewer`); where GitHub does not say within IDENTITY_MS,
//     or names no bot, it is asked once more at once. A second failure hands that token on with none of these, logs one
//     line, and is not kept: the claim's next token asks again. A named App is kept for the claim.
// Nothing is written to a file, argv, the image's env, the run's folder, $HOME, /tmp, a repository's config or a remote
// URL: the token lives in the command's environment while it runs, and a kept or persistent computer keeps nothing of it.
//
// When: lazily, at a command, when the run holds no token or its token has under RENEW_UNDER_MS left, so every command
// is handed one with at least that long to go. Concurrent commands share one ask. An ask that gives no token (the
// operator's `unavailable`, any other answer, no answer in 10 s, or a token with RENEW_UNDER_MS or less left) is
// remembered for UNAVAILABLE_MS, and every command meanwhile runs at once without GitHub's variables: a burst of
// commands asks once.
//
// Held and revoked: each token joins the runner's redactor (its `carry` for the run, so the run's journal is cut of it
// too) before any command is handed it, so a command's output, the model's context, the timeline, a trace or a log never
// carry it. When the claim is let go, every token it was handed is revoked at GitHub
// (DELETE /installation/token: an installation token revokes itself, as github-app.ts revokes the App's own), once more
// where GitHub did not answer or could not then. How many it did not confirm is one log line. A runner that dies before
// that revokes none: those lapse by themselves, within the hour.
//
// Where: the runner's claim asks it (runOperatorGithub with the store's settings and seal key: the server's own hook
// beside it, else the server's relay through the store), and a run's own process asks its runner for it (held.ts
// githubToken), holding each token in its own redactor too. A shell under a bash policy is handed none (run-tools.ts):
// the read-only policy turns git's transports off (protocol.allow never), and a stricter policy is never loosened.
import { bashPolicyOf } from "../bash-read-only.js";
import { GITHUB_API } from "../github.js";
import { githubTokenOf } from "../learning-judge.js";
import { MIN_SECRET } from "../redact/secrets.js";
import { keyEnded, keySum, sha256Of } from "../run-keys-ended.js";
import { held } from "./held.js";
import { keepValue, type KeepDeps } from "./kept-values.js";

/** The one value RunCreate's `github` takes: the run's GitHub token comes from its operator's launch hook. */
export const GITHUB_OPERATOR = "operator";

/** Whether a pane's commands are handed the run's operator token: the run was launched with `github: "operator"` and its
 *  revision's tool settings set no bash policy (as run-tools.ts hands a shell under one none). Every pane CLI's commands
 *  go by it: pi's and Claude Code's through the tool bridge (pane-bridge.ts), Codex's through its exec-server relay and a
 *  person's `!command` (onepassword/codex-secrets.ts). */
export const paneGetsOperatorToken = (github: string | undefined, toolSettings: unknown): boolean => github === GITHUB_OPERATOR && bashPolicyOf(toolSettings) === undefined;

/** A command is handed a token with at least this long to go: one with less is asked for again first. */
export const RENEW_UNDER_MS = 30 * 60_000;

/** How long an ask that gave no token is remembered before the next command asks again. */
export const UNAVAILABLE_MS = 60_000;

/** The credential helper git runs for https://github.com: it answers `get` with the token in the command's own
 *  environment ($GH_TOKEN), and does nothing for `store` or `erase`. */
export const GITHUB_CREDENTIAL_HELPER = '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';

/** The config key of git's credential helper for GitHub alone. */
const HELPER_KEY = "credential.https://github.com.helper";

/** The git author and committer a command of the run commits as: the GitHub App its token belongs to. */
export type OperatorIdentity = { readonly name: string; readonly email: string };

/** A token the operator gave for a run, when it expires (ms since the epoch), and the App it belongs to where GitHub
 *  named it. */
export type OperatorToken = { readonly token: string; readonly expiresAt: number; readonly identity?: OperatorIdentity };

/** One ask of the operator for the run's token: a token, or undefined for none. Never throws. */
export type OperatorAsk = () => Promise<OperatorToken | undefined>;

/** A shell command's environment given the run's own for it (`env`): the same with GitHub's variables added where the
 *  run holds a token, else `env` as it is. */
export type CommandEnv = (env: Readonly<Record<string, string>>) => Promise<Readonly<Record<string, string>>>;

/** A token as a command may be handed it: printable ASCII with no space (so it reads back whole from a credential
 *  helper's line), long enough for the redactor to cut, and short enough to be a token. */
const TOKEN_SHAPE = /^[\x21-\x7e]+$/;
const TOKEN_MAX = 1024;
export const tokenShaped = (token: unknown): token is string => typeof token === "string" && token.length >= MIN_SECRET && token.length <= TOKEN_MAX && TOKEN_SHAPE.test(token);

/** `identity`'s git variables, less each one `env` sets itself. */
function identityEnv(env: Readonly<Record<string, string>>, identity: OperatorIdentity | undefined): Record<string, string> {
  if (!identity) return {};
  const all = { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
  return Object.fromEntries(Object.entries(all).filter(([name]) => env[name] === undefined));
}

/** `env` with GitHub's variables for `token`: GH_TOKEN, no prompt from gh or git, the credential helper appended after
 *  any GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n entries `env` already holds (their indexes kept, the count raised), and
 *  git's author and committer for `identity` where `env` names none. */
export function githubCommandEnv(env: Readonly<Record<string, string>>, token: string, identity?: OperatorIdentity): Record<string, string> {
  const given = Number(env.GIT_CONFIG_COUNT ?? "0");
  const count = Number.isSafeInteger(given) && given > 0 ? given : 0;
  return {
    ...env,
    ...identityEnv(env, identity),
    GH_TOKEN: token,
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: HELPER_KEY,
    [`GIT_CONFIG_VALUE_${count}`]: "",
    [`GIT_CONFIG_KEY_${count + 1}`]: HELPER_KEY,
    [`GIT_CONFIG_VALUE_${count + 1}`]: GITHUB_CREDENTIAL_HELPER,
  };
}

/** One claim's operator tokens. */
export interface OperatorGithubTokens {
  /** The token a command is handed now: the one held while it has RENEW_UNDER_MS or more left, else a new one asked
   *  for (one ask shared by every caller meanwhile); undefined when there is none, or an ask gave none in the last
   *  UNAVAILABLE_MS. Never throws. */
  current(): Promise<OperatorToken | undefined>;
  /** A command's environment (CommandEnv): `env` with GitHub's variables for current()'s token, or as it is. */
  commandEnv: CommandEnv;
  /** Every token it was handed, for a view that cuts them (a pane's screen mask). */
  shown(): readonly string[];
  /** The claim is let go: nothing more is asked, and every token it was handed is revoked. Resolves once each revoke
   *  answered or failed; those that failed are said in one log line, by their number. */
  release(): Promise<void>;
}

/** A claim's operator tokens over `ask`. `hold`: each new token, before any command is handed it (the redactor's carry).
 *  `keep`: each new token, kept sealed with what the run's launch handed it (kept-values.ts) before any command is handed
 *  it, so a served read of the run's files cuts it too; one not kept is handed to no command, and is kept at the next
 *  command's ask instead of asking for another (none: a run's own process, whose runner kept it). It says why a token
 *  was not kept, else nothing.
 *  `revoke`: each token at the release (none: a run's own process, whose runner revokes them); it says why a token was
 *  not confirmed revoked, else nothing. `run`: the run the log names.
 *  `identify`: the App a token belongs to, asked before the token is handed on, once more at once when it names none; a
 *  named App is kept, a failure is not (none: a run's own process, whose runner's tokens carry it). */
export function operatorGithubTokens(options: { readonly ask: OperatorAsk; readonly hold: (token: string) => void; readonly keep?: (token: string) => Promise<string | void>; readonly revoke?: (token: string) => Promise<string | void>; readonly run?: string; readonly identify?: (token: string) => Promise<OperatorIdentity | undefined>; readonly now?: () => number }): OperatorGithubTokens {
  const now = options.now ?? Date.now;
  const handed = new Set<string>();
  let held: OperatorToken | undefined;
  let quietUntil = 0;
  let asking: Promise<OperatorToken | undefined> | undefined;
  let released = false;
  let identity: OperatorIdentity | undefined;
  // The App is kept once named. A failure is not: it is tried once more here, and again with the next token.
  const identified = async (token: string): Promise<OperatorIdentity | undefined> => {
    if (identity || !options.identify) return identity;
    const once = () => options.identify!(token).catch(() => undefined);
    identity = await once();
    if (!identity && !released) identity = await once();
    if (!identity && !released) console.warn("[runner] GitHub did not name the App of the operator's token (asked twice): its commands get no git identity until the next token");
    return identity;
  };
  const lasts = (one: OperatorToken | undefined): one is OperatorToken => one !== undefined && one.expiresAt - now() >= RENEW_UNDER_MS;
  // A token given and not kept (`keep`): tried again at the next command, while it lasts.
  let unkept: OperatorToken | undefined;
  let saidWhy: string | undefined;
  const ask = async (): Promise<OperatorToken | undefined> => {
    const got = lasts(unkept) ? unkept : await options.ask().catch(() => undefined);
    unkept = undefined;
    if (got && tokenShaped(got.token) && Number.isFinite(got.expiresAt)) {
      // Held before anything else sees it, even one too short to hand on: it is revoked at the release like any other.
      if (!handed.has(got.token)) options.hold(got.token);
      handed.add(got.token);
      // Landed after the release began: the release, which waits on this ask, revokes it with the rest.
      if (released) return undefined;
      if (lasts(got)) {
        const why = await options.keep?.(got.token).catch(() => "keeping it failed");
        if (why !== undefined) {
          unkept = got;
          // Once for a reason, not at every command that asks.
          if (why !== saidWhy && !released) console.warn(`[runner] ${options.run ? `run ${options.run}: ` : ""}its operator's GitHub token was not kept with its launch secrets (${why}): its commands get none until it is`);
          saidWhy = why;
          return undefined;
        }
        saidWhy = undefined;
        if (released) return undefined;
        const app = await identified(got.token);
        return (held = app ? { ...got, identity: app } : got);
      }
    }
    quietUntil = now() + UNAVAILABLE_MS;
    return undefined;
  };
  const current = async (): Promise<OperatorToken | undefined> => {
    if (released) return undefined;
    if (lasts(held)) return held;
    if (now() < quietUntil) return undefined;
    asking ??= ask().finally(() => (asking = undefined));
    const got = await asking;
    return released ? undefined : got;
  };
  return {
    current,
    commandEnv: async (env) => {
      const one = await current();
      return one ? githubCommandEnv(env, one.token, one.identity) : env;
    },
    shown: () => [...handed],
    release: async () => {
      released = true;
      held = undefined;
      // An ask under way is waited out (it is bounded), so a token it brings is revoked here too, before this resolves.
      await asking?.catch(() => undefined);
      const why = (await Promise.all([...handed].map((token) => options.revoke?.(token).catch(() => "the revoke failed")))).filter((one) => one !== undefined);
      if (why.length) console.warn(`[runner] ${options.run ? `run ${options.run}: ` : ""}GitHub did not confirm that ${why.length} of the run's ${handed.size} GitHub tokens ${why.length === 1 ? "is" : "are"} revoked (${[...new Set(why)].join("; ")}): each lapses within the hour`);
    },
  };
}

/** How long the ask for the token's App waits for GitHub. */
export const IDENTITY_MS = 3_000;

/** A GitHub App's bot account as `viewer.login` names it. */
const BOT_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}\[bot\]$/;

/** The GitHub App the installation token `token` belongs to, asked of GitHub's API `api`: its bot's login, at the noreply
 *  address GitHub credits to that account. Undefined where GitHub does not say within `ms`, or names no bot. Never
 *  throws. */
export async function installationIdentity(token: string, api: string = GITHUB_API, ms: number = IDENTITY_MS): Promise<OperatorIdentity | undefined> {
  try {
    const res = await fetch(`${api.replace(/\/+$/, "")}/graphql`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "agentrun-serve", authorization: `token ${token}` },
      body: JSON.stringify({ query: "{viewer{login databaseId}}" }),
      redirect: "error",
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const viewer = ((await res.json()) as { data?: { viewer?: { login?: unknown; databaseId?: unknown } } } | null)?.data?.viewer;
    const { login, databaseId: id } = viewer ?? {};
    if (typeof login !== "string" || !BOT_LOGIN.test(login) || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
    return { name: login, email: `${id}+${login}@users.noreply.github.com` };
  } catch {
    return undefined;
  }
}

/** How long one try of a revoke waits for GitHub, and how long the second waits after the first: 10 s in all, which the
 *  claim's release waits at most. */
const REVOKE_TRY_MS = 4_500;
const REVOKE_AGAIN_MS = 1_000;

/** `token` revoked at GitHub's API `api` (GitHub's own, or a test's fake): DELETE /installation/token, the token its own
 *  credential. Tried once more where GitHub gave no answer, a 429 or a 5xx. Undefined once the token is gone (a 401 or a
 *  404 says that it was already), else why that is not known, without the token. Never throws. */
export async function revokeInstallationToken(token: string, api: string = GITHUB_API, { tryMs = REVOKE_TRY_MS, againMs = REVOKE_AGAIN_MS }: { readonly tryMs?: number; readonly againMs?: number } = {}): Promise<string | undefined> {
  const once = async (): Promise<number | undefined> => {
    try {
      const res = await fetch(`${api.replace(/\/+$/, "")}/installation/token`, {
        method: "DELETE",
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "agentrun-serve", authorization: `token ${token}` },
        signal: AbortSignal.timeout(tryMs),
      });
      await res.body?.cancel().catch(() => undefined);
      return res.status;
    } catch {
      return undefined;
    }
  };
  let status = await once();
  if (status === undefined || status === 429 || status >= 500) {
    await new Promise((resolve) => setTimeout(resolve, againMs));
    status = await once();
  }
  if (status === undefined) return "no answer";
  return (status >= 200 && status < 300) || status === 401 || status === 404 ? undefined : `HTTP ${status}`;
}

/** What a claim's operator tokens are asked through: the store's settings (the server's row says whether it has a launch
 *  hook), the data directory (a runner beside the server asks it in its process), the runner's seal key (it opens the
 *  relay's sealed answer; none in a run's own process, which asks its runner instead), and GitHub's API (a test's fake). */
export type OperatorGithubDeps = { readonly store: { readonly settings: Parameters<typeof githubTokenOf>[0] } & KeepDeps["store"]; readonly sealKey?: Buffer | undefined; readonly data: string; readonly githubApi?: string | undefined };

/** Run `run`'s operator tokens for one claim, each handed to `hold` (which holds it in the claim's redactors and carries
 *  it for the run, so its journal is cut of it):
 *  in a run's own process (no seal key, a runner to ask: held.ts), its runner's, which asks, holds and revokes them too;
 *  in a runner, asked of the server's launch hook (githubTokenOf), each revoked at the release. */
export function runOperatorGithub(deps: OperatorGithubDeps, run: { readonly runId: string; readonly epoch: number; readonly agentId: string; readonly labels: Readonly<Record<string, string>> }, hold: (token: string) => void): OperatorGithubTokens {
  const runner = deps.sealKey === undefined ? held() : undefined;
  if (runner) return operatorGithubTokens({ ask: () => runner.githubToken(), hold });
  const ask = githubTokenOf(deps.store.settings, deps.data, { sealKey: deps.sealKey });
  return operatorGithubTokens({
    ask: () => ask({ kind: "github_token", agent_id: run.agentId, run_id: run.runId, labels: { ...run.labels } }),
    hold,
    keep: (token) => keepValue(deps, run, token),
    run: run.runId,
    revoke: async (token) => {
      const why = await revokeInstallationToken(token, deps.githubApi);
      // Its later turns' files need not wait for one that opens nothing any more.
      if (why === undefined && deps.sealKey) await keyEnded(deps.store, run.runId, [keySum(deps.sealKey, run.runId, sha256Of(token))]).catch(() => undefined);
      return why;
    },
    identify: (token) => installationIdentity(token, deps.githubApi),
  });
}
