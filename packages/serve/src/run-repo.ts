// The repository a run a person starts reaches (the start body's `repo`): what an agent is bound to, and which one a start
// may name. A run a GitHub trigger starts has its repository from the signed event; a run started by hand has none unless
// the start gives it, since the GitHub App's token is made for one repository and never for all it covers.
//
// An agent is bound to the repositories its GitHub triggers take events from: each rule's `where` condition on
// /repository/full_name, its `in` list. A start's `repo` must be one of them, so a start never reaches a repository the
// agent's own triggers do not; naming one the agent is not bound to is refused in words. A start that names none takes the
// agent's repository when it is bound to exactly one. A trigger rule with no such condition takes every repository the App
// is installed on: the agent is then bound to all of them (`open`), a start may name any, and none is taken by default.
// An agent may also name its own repository (its definition's `repo`, a plain binding with no trigger): it joins the ones
// its triggers name.
//
// A leaf module: validate.ts reads REPO_NAME and agentRepoIssue from here, so this imports nothing of serve's.

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `owner/name`, as github.ts githubTargetOf reads a repository. */
export const REPO_NAME = /^[^/\s]+\/[^/\s]+$/;

/** A GitHub owner (a user or an organization: letters, digits and single dashes inside, at most 39) and a repository's
 *  name (letters, digits, ".", "_" and "-", at most 100, never "." or ".."), as GitHub spells them. */
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** Why `value` is no repository an agent's definition may name as its own (`repo`), or undefined when it is one:
 *  `owner/name` (REPO_NAME), each part as GitHub spells one, since the server's clone and push build its URL from it. */
export function agentRepoIssue(value: unknown): string | undefined {
  if (typeof value !== "string" || !REPO_NAME.test(value)) return "is a GitHub repository as owner/name";
  const [owner = "", name = ""] = value.split("/");
  if (!GITHUB_OWNER.test(owner) || !GITHUB_NAME.test(name) || name === "." || name === "..") return "is a GitHub repository as owner/name, each part as GitHub spells one (letters, digits and dashes for the owner; letters, digits, \".\", \"_\" and \"-\" for the name)";
  return undefined;
}

/** What an agent's GitHub triggers bind it to: the repositories they name, and whether one takes events from any. */
export type RepoBinding = { readonly repos: readonly string[]; readonly open: boolean };

const FULL_NAME = "/repository/full_name";

/** `agentId`'s binding, from the triggers (their source and target as stored) and its own repository (`own`, its
 *  definition's `repo`): none (no repos, not open) for an agent no GitHub trigger starts and that names none. */
export function bindingOf(triggers: readonly { readonly source: unknown; readonly target: unknown }[], agentId: string, own?: string): RepoBinding {
  const repos: string[] = own !== undefined && REPO_NAME.test(own) ? [own] : [];
  let open = false;
  for (const { source, target } of triggers) {
    if (!isObject(target) || target.kind !== "start_run" || target.agent_id !== agentId) continue;
    if (!isObject(source) || source.kind !== "github") continue;
    const rules = Array.isArray(source.accept) ? source.accept : [];
    // A github trigger with no accept takes every event the App sends, from any repository.
    if (!rules.length) open = true;
    for (const rule of rules) {
      // A rule's conditions all hold: each `in` list on the repository narrows the rule, so they are intersected; rules
      // are alternatives, so what they name is joined.
      let named: string[] | undefined;
      for (const c of isObject(rule) && Array.isArray(rule.where) ? rule.where : []) {
        if (!isObject(c) || c.pointer !== FULL_NAME || !Array.isArray(c.in)) continue;
        const list = c.in.filter((v): v is string => typeof v === "string" && REPO_NAME.test(v));
        named = named === undefined ? list : named.filter((r) => list.some((l) => l.toLowerCase() === r.toLowerCase()));
      }
      if (named === undefined) open = true;
      for (const repo of named ?? []) if (!repos.some((r) => r.toLowerCase() === repo.toLowerCase())) repos.push(repo);
    }
  }
  return { repos, open };
}

/** The repository a manual start runs against: `named` (the body's `repo`) when it is one the agent is bound to, else the
 *  agent's one repository when `named` is absent and the first message names none (`words`: it names its own). Undefined
 *  when the run is to have none. `refused`: why a named one is not allowed, in words for the 422. */
export function repoOf(binding: RepoBinding, named: string | undefined, words: boolean): { repo?: string; refused?: string } {
  if (named === undefined) return !binding.open && binding.repos.length === 1 && !words ? { repo: binding.repos[0]! } : {};
  const bound = binding.repos.find((r) => r.toLowerCase() === named.toLowerCase());
  if (bound) return { repo: bound };
  if (binding.open) return { repo: named };
  return {
    refused: binding.repos.length
      ? `This agent is bound to ${binding.repos.join(", ")}, not ${named}: start the run with one of those, or leave repo out.`
      : `This agent is bound to no GitHub repository, so a run of it cannot name ${named}: bind it with a GitHub trigger whose accept names the repository, or write the repository's URL in the run's first message.`,
  };
}
