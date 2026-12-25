// A github_app MCP server's credential for one run (the runner's MCP claim step, runner/mcp-claim.ts): an installation
// token the server's GitHub App mints (github.ts mintInstallationToken, given here as `mint`, its App id and key bound by
// the runner), narrowed to the run's repository. It is minted at every launch (each claim), held in the step's memory
// only (never sealed into mcp_servers, the journal or run_live: it lasts an hour and is minted again at will), is held by
// the run's one redactor as the claim step hands it over (each mint), and is minted again with REFRESH_BEFORE_MS left, mid-run, so a long run's calls never carry an expired
// token. A token that could not be renewed answers its calls in words once it expires, never a crash. One claim per run
// mints for itself: there is no stored token to share, so no refresh lease.
import { githubReadScope, type GithubReadScope } from "../github-read-scope.js";
import type { GithubPermissions } from "../github.js";

/** The App's answer for one repository: a token and when it expires (ms), or why not. `permissions` narrows the token
 *  below the App's own (a checkout's: contents read alone). */
export type GithubAppMint = (target: { installation?: number; repo: string }, permissions?: GithubPermissions) => Promise<
  { ok: true; token: string; expires_at: number } | { ok: false; reason: "not_installed" | "no_repo" | "github_failed" | "disconnected" | "withheld"; message: string }
>;

/** What the runner gives the step for a run's github_app servers: the bound mint, and the run's repository (from its
 *  GitHub firing, or the first github.com repository URL in its input); none when the run names no repository. */
export interface GithubAppAccess {
  readonly mint: GithubAppMint;
  readonly target: { readonly installation?: number; readonly repo: string } | undefined;
  /** Revokes an installation token this access minted (best effort): one dropped at release or on a disconnect. */
  readonly revoke?: (token: string) => Promise<void>;
  /** Whether the App is still the one this access mints with (its id and key): read before each call, so a disconnect
   *  or a new App stops a run's token at its next call, not at its next mint. */
  readonly same?: () => Promise<boolean>;
  /** Why this run may not use the App at all (a run in a workspace: GITHUB_UNUSABLE.inWorkspace): its calls are refused
   *  in these words, its mint refuses in them too, and GitHub is asked nothing. */
  readonly withheld?: string;
}

/** A timer the step arms: the refresh before expiry, the expiry itself. */
export type GithubTimer = (fire: () => void, ms: number) => { clear(): void };

/** How long before its expiry a token is minted again: GitHub's tokens last an hour, so at 55 minutes. */
export const REFRESH_BEFORE_MS = 5 * 60_000;

/** Why a github_app server's calls are refused unsent, in the words the gateway gives the model. */
export const GITHUB_UNUSABLE = {
  noAccess: "this server has no GitHub App set up for its runs (Settings → GitHub)",
  inWorkspace: "a workspace doesn't use this server's GitHub App, so only public repositories are read",
  noRepo: "this run names no GitHub repository, so the GitHub App has no repository to make a token for. The server is connected: start the run with a repository (`repo` in the start body, or https://github.com/<owner>/<repo> in its first message), or bind the agent to one repository with a GitHub trigger",
  notInstalled: (repo: string) => `the GitHub App is not installed on ${repo}: install it from Settings → GitHub`,
  failed: (message: string) => `GitHub did not make a token for this run (${message})`,
  expired: (message: string) => `its GitHub App token expired and a new one could not be made (${message})`,
  disconnected: "the GitHub App this run's token came from was disconnected or replaced on this server (Settings → GitHub)",
};

type Entry = { headers?: Record<string, string>; unopened?: string; scope?: GithubReadScope; expires_at?: number };

const REAL_TIMER: GithubTimer = (fire, ms) => {
  const timer = setTimeout(fire, Math.min(Math.max(0, ms), 2 ** 31 - 1));
  timer.unref();
  return { clear: () => clearTimeout(timer) };
};

/** One run's github_app tokens, by server: `open` mints one (or keeps a token with more than REFRESH_BEFORE_MS left) and
 *  hands its entry to `put`, then keeps it fresh until `release`. */
export function githubTokens(access: GithubAppAccess | undefined, { now = Date.now, arm = REAL_TIMER }: { now?: () => number; arm?: GithubTimer } = {}) {
  const setting = process.env.AGENTRUN_MCP_REPOSITORY_READ;
  const scope = setting !== undefined && access?.target ? githubReadScope(setting, access.target.repo) : undefined;
  const credential = (token: string, expires: number): Entry => ({
    headers: { authorization: `Bearer ${token}` },
    ...(scope ? { scope, expires_at: expires } : {}),
  });
  const held = new Map<string, { token: string; expiresAt: number; timers: { clear(): void }[]; put: (entry: Entry) => void }>();
  /** The tokens a refresh replaced, by server, until they expire: a call already sent may still carry one, so it is not
   *  revoked at the refresh, only when its server's access ends (drop) or the run's does (release). */
  const replaced = new Map<string, { token: string; expiresAt: number }[]>();
  let released = false;
  /** Each server's access epoch: a drop ends it, so a mint that was out across the drop (a refresh while check() found
   *  the App gone) installs nothing; its token is revoked. */
  const epochs = new Map<string, number>();
  const epochOf = (name: string) => epochs.get(name) ?? 0;

  const clear = (name: string) => {
    for (const timer of held.get(name)?.timers ?? []) timer.clear();
    held.delete(name);
  };
  const revoke = (token: string) => void access?.revoke?.(token).catch(() => undefined);
  /** `name`'s tokens, the one held and every one a refresh replaced that has not expired, revoked at GitHub as they are
   *  dropped: never left live past its run or its App. */
  const drop = (name: string) => {
    epochs.set(name, epochOf(name) + 1);
    const token = held.get(name)?.token;
    clear(name);
    if (token) revoke(token);
    for (const old of replaced.get(name) ?? []) if (old.expiresAt > now()) revoke(old.token);
    replaced.delete(name);
  };

  /** A token minted for `name` and put; its refresh and its expiry armed. On a refresh that fails, the token held keeps
   *  working until it expires, then the server's calls are refused in words. */
  const mint = async (name: string, put: (entry: Entry) => void, refreshing: boolean): Promise<void> => {
    if (!access) return put({ unopened: GITHUB_UNUSABLE.noAccess });
    if (access.withheld) return put({ unopened: access.withheld });
    if (!access.target) return put({ unopened: GITHUB_UNUSABLE.noRepo });
    if (setting !== undefined && !scope) return put({ unopened: "The GitHub MCP read scope is invalid or does not cover this repository. Nothing was sent." });
    const epoch = epochOf(name);
    let got: Awaited<ReturnType<GithubAppMint>>;
    try {
      got = scope ? await access.mint(access.target, { contents: "read" }) : await access.mint(access.target);
    } catch (error) {
      got = { ok: false, reason: "github_failed", message: String((error as Error)?.message ?? error) };
    }
    // A mint that came back after the run's access ended, or the server's (its token dropped meanwhile, its calls
    // refused): its token is revoked at once, never held, and the refusal stands.
    if (released || epochOf(name) !== epoch) {
      if (got.ok) revoke(got.token);
      return;
    }
    // The App disconnected or replaced since the claim: the token held stops now, revoked, never used to its expiry.
    if (!got.ok && got.reason === "disconnected") {
      drop(name);
      return put({ unopened: GITHUB_UNUSABLE.disconnected });
    }
    if (!got.ok) {
      const why = got.reason === "not_installed" ? GITHUB_UNUSABLE.notInstalled(access.target.repo) : got.reason === "no_repo" ? GITHUB_UNUSABLE.noRepo : GITHUB_UNUSABLE.failed(got.message);
      const kept = held.get(name);
      // A refresh that failed: the token held is used until it expires, then refused in words.
      if (refreshing && kept && kept.expiresAt > now()) {
        for (const timer of kept.timers) timer.clear();
        kept.timers = [arm(() => {
          if (released) return;
          clear(name);
          put({ unopened: GITHUB_UNUSABLE.expired(got.ok ? "" : got.message) });
        }, kept.expiresAt - now())];
        return;
      }
      clear(name);
      return put({ unopened: why });
    }
    const previous = held.get(name);
    if (previous && previous.token !== got.token) replaced.set(name, [...(replaced.get(name) ?? []).filter((old) => old.expiresAt > now()), { token: previous.token, expiresAt: previous.expiresAt }]);
    clear(name);
    const entry = { token: got.token, expiresAt: got.expires_at, timers: [] as { clear(): void }[], put };
    held.set(name, entry);
    put(credential(got.token, got.expires_at));
    entry.timers.push(arm(() => void (!released && mint(name, put, true)), got.expires_at - REFRESH_BEFORE_MS - now()));
  };

  return {
    /** `name`'s token: the one held while it has more than REFRESH_BEFORE_MS left (a claim's fresh() again mints
     *  nothing), else a new one. */
    async open(name: string, put: (entry: Entry) => void): Promise<void> {
      const kept = held.get(name);
      if (kept && kept.expiresAt - now() > REFRESH_BEFORE_MS) {
        kept.put = put;
        return put(credential(kept.token, kept.expiresAt));
      }
      await mint(name, put, false);
    },
    /** Before a call of `name`: the token held for it, when the App it was minted under is gone or replaced, is dropped
     *  and revoked, and the server's calls refused in words. */
    async check(name: string): Promise<void> {
      const kept = held.get(name);
      // A read that fails throws on: the gateway refuses the call unsent, the token kept (fail closed, never dropped).
      if (!kept || !access?.same || (await access.same())) return;
      if (released) return;
      // The App is gone or replaced: whatever is held now (a refresh may have replaced the token while the read waited)
      // is dropped and revoked, and the server's calls refused, never sent on the replacement.
      const now_ = held.get(name) ?? kept;
      drop(name);
      now_.put({ unopened: GITHUB_UNUSABLE.disconnected });
    },
    /** Every token dropped and revoked, and every timer stopped: the loop ended, or the claim is lost. */
    release(): void {
      released = true;
      for (const name of new Set([...held.keys(), ...replaced.keys()])) drop(name);
    },
  };
}
