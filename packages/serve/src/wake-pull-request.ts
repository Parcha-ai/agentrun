// What wakes a run that waits for a pull request (a github source with `pull_request`, which the wake tool alone makes):
// read from the signed event alone, with no request to GitHub.
// - A review on it (pull_request_review submitted), by an app installed there or by a person the repository trusts (its
//   owner, a member, a collaborator). Never one by this server's own App, which is how the run itself answers.
// - A check of its newest commit that failed (check_run completed). A check of an older commit that ends after a push is
//   no news, nor is a cancelled one.
// - The pull request merged or closed: the last thing it hears of it.
// A push is no news. It takes back what is not told yet of the commit before it (`moved`).
// GitHub sends no event when a pull request comes to conflict with its base, and none when every check has passed: a run
// that needs those sets a time as well, and looks.
// What the run is told is one line of names and links, each of a checked shape: never a title, a comment or any other
// words of whoever caused the event.
import type { Rule } from "./trigger-accept.js";
import type { Source } from "./trigger-adapter.js";
import { isObject, type Json } from "./validate.js";

export type WatchedPull = { readonly repository: string; readonly number: number };

const SHA = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9-]{1,100}(\[bot\])?$/;
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];
const FAILED = ["failure", "timed_out", "startup_failure", "action_required"];
const REVIEWS: Readonly<Record<string, string>> = { approved: "approved it", changes_requested: "asked for changes", commented: "commented" };

const at = (value: unknown, ...path: string[]): unknown => path.reduce<unknown>((one, key) => (isObject(one) ? one[key] : undefined), value);
/** A check's name as a line may carry it: its letters, digits and plain marks, 80 characters at most. */
const plain = (value: unknown): string => (typeof value === "string" ? value.replace(/[^\p{L}\p{N} .,()/:+_-]/gu, "").trim().slice(0, 80) : "") || "unnamed";
/** `value` when it is a link into `repository` on the host that names it. */
const linkIn = (value: unknown, repository: string): string | undefined => {
  const url = typeof value === "string" && value.length <= 500 && /^[\x21-\x7e]+$/.test(value) ? URL.parse(value) : null;
  return url?.protocol === "https:" && url.pathname.toLowerCase().startsWith(`/${repository.toLowerCase()}/`) && !/["<>]/.test(value as string) ? (value as string) : undefined;
};

export function watchedPull(value: unknown): WatchedPull | undefined {
  if (!isObject(value) || Object.keys(value).some((key) => key !== "repository" && key !== "number")) return undefined;
  const { repository, number } = value;
  return typeof repository === "string" && REPOSITORY.test(repository) && !/\/\.{1,2}$/.test(repository) && Number.isSafeInteger(number) && (number as number) > 0 ? { repository, number: number as number } : undefined;
}

/** The source of a wake on `pull`: its accept names the same events, coarsely, for a server that reads no `pull_request`. */
export function pullSource(pull: WatchedPull): Source {
  const where = [{ pointer: "/repository/full_name", in: [pull.repository] }, { pointer: "/pull_request/number", in: [pull.number] }];
  const accept: Rule[] = [
    { event: "pull_request", actions: ["closed"], where },
    { event: "pull_request_review", actions: ["submitted"], where },
    { event: "check_run", actions: ["completed"], where: [where[0]!, { pointer: "/check_run/pull_requests/0/number", in: [pull.number] }] },
  ];
  return { kind: "github", accept, pull_request: pull };
}

/** What an event says of a watched pull request. `line`: news, in words the run is told (`head`: the commit a check is of);
 *  `closed`: nothing follows it; `moved`: a push, its new head. */
export type PullNews = { readonly line: string; readonly head?: string; readonly closed?: true } | { readonly moved: string };

/** What `event` with the signed body `doc` says of `pull`, or undefined for nothing. `app`: the slug of this server's App. */
export function pullNews(pull: WatchedPull, event: string | undefined, doc: unknown, app: string | undefined): PullNews | undefined {
  const repository = at(doc, "repository", "full_name");
  if (typeof repository !== "string" || repository.toLowerCase() !== pull.repository.toLowerCase()) return undefined;
  const action = at(doc, "action");
  const page = linkIn(at(doc, "pull_request", "html_url"), repository) ?? `${pull.repository}#${pull.number}`;
  if (event === "check_run") {
    const check = at(doc, "check_run") as Json | undefined;
    const pulls = at(check, "pull_requests");
    const mine = Array.isArray(pulls) ? pulls.find((one) => at(one, "number") === pull.number) : undefined;
    const head = at(check, "head_sha");
    if (action !== "completed" || !mine || typeof head !== "string" || !SHA.test(head) || at(mine, "head", "sha") !== head || !FAILED.includes(String(at(check, "conclusion")))) return undefined;
    const link = linkIn(at(check, "html_url"), repository);
    return { line: `Check "${plain(at(check, "name"))}" ended ${String(at(check, "conclusion"))} on commit ${head.slice(0, 12)}${link ? `: ${link}` : "."}`, head };
  }
  if (at(doc, "pull_request", "number") !== pull.number) return undefined;
  if (event === "pull_request" && action === "synchronize") {
    const head = at(doc, "pull_request", "head", "sha");
    return typeof head === "string" && SHA.test(head) ? { moved: head } : undefined;
  }
  if (event === "pull_request" && action === "closed") return { line: `The pull request was ${at(doc, "pull_request", "merged") === true ? "merged" : "closed without a merge"}: ${page}`, closed: true };
  if (event === "pull_request_review" && action === "submitted") {
    const login = at(doc, "review", "user", "login");
    const said = REVIEWS[String(at(doc, "review", "state")).toLowerCase()];
    if (typeof login !== "string" || !LOGIN.test(login) || !said) return undefined;
    const bot = at(doc, "review", "user", "type") === "Bot";
    if (bot ? app !== undefined && login.toLowerCase() === `${app.toLowerCase()}[bot]` : !TRUSTED.includes(String(at(doc, "review", "author_association")))) return undefined;
    return { line: `A review: ${login} ${said}: ${linkIn(at(doc, "review", "html_url"), repository) ?? page}` };
  }
  return undefined;
}
