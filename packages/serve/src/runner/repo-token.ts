// Which token a pane's work on its agent's repository uses (agent-repo.ts: the clone, push_branch and open_pull_request;
// repo-mirror.ts: the workspace's mirror).
//   - The server's GitHub App (github-app.ts githubAppAccess), for a run the App serves, as before.
//   - A run in a workspace is withheld the App (github-app.ts withheld): the App is the server operator's, never a
//     workspace's, and that stays so. When such a run was started with `github: "operator"` (operator-github.ts), its
//     repository work uses the run's operator token instead: the one its launch hook's host mints for the person the run
//     is for, the token a headless run's shell commands are handed.
//   - Anything else: the App's access as it is (none, or the workspace's refusal in words).
//
// The operator token is used by the server alone: on a clone's or a push's stdin and in a pull request's Authorization
// header, as the App's is. It is never put in the pane CLI's environment, its commands' environment, argv, a file or the
// workspace, and it is in the run's redactor before any use (operator-github.ts holds each token as it arrives). It is
// not revoked after each use, as an App token is: the claim's operator tokens are shared by every use and revoked once,
// when the claim is let go (operator-github.ts release).
//
// Its permissions are its host's: AgentRun asks the hook for no narrower token. What the server does with it stays as
// narrow as with the App's: the run's one repository (its launch's `repo`), a push never to the repository's default
// branch, and a pull request only from a branch this claim pushed.
import type { GithubAppAccess, GithubAppMint } from "./mcp-github.js";
import type { OperatorGithubTokens } from "./operator-github.js";

/** What the run's repository work mints with: a mint and, for the App's own tokens, a revoke after each use; `from`
 *  names the source, for the runner's log. */
export type RepoMint = { readonly mint?: GithubAppMint; readonly revoke?: (token: string) => Promise<void>; readonly from: "app" | "operator" | "none" };

/** Why an operator mint made no token: the launch hook's host gave the run none (unavailable, no answer, or a token
 *  too close to its expiry). */
export const NO_OPERATOR_TOKEN = "the launch hook's host gave this run no GitHub token";

/** A mint over the claim's operator tokens: their current token whatever the repository or permissions asked (the
 *  host's token is the run's whole GitHub access), or why there is none. Never throws. */
export function operatorMint(tokens: Pick<OperatorGithubTokens, "current">): GithubAppMint {
  return async () => {
    const one = await tokens.current().catch(() => undefined);
    return one ? { ok: true, token: one.token, expires_at: one.expiresAt } : { ok: false, reason: "github_failed", message: NO_OPERATOR_TOKEN };
  };
}

/** The mint a pane's repository work uses, from the App's access for the claim (`app`, undefined when the server has
 *  none the runner opens) and the claim's operator tokens (`operator`, when the run was started with `github:
 *  "operator"` and no bash policy holds it): the operator's only for a run withheld the App, else the App's. */
export function repoMintOf(app: GithubAppAccess | undefined, operator: Pick<OperatorGithubTokens, "current"> | undefined): RepoMint {
  if (app?.withheld !== undefined && operator !== undefined) return { mint: operatorMint(operator), from: "operator" };
  if (app === undefined) return { from: "none" };
  return { mint: app.mint, ...(app.revoke ? { revoke: app.revoke } : {}), from: "app" };
}
