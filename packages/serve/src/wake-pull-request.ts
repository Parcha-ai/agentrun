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
// Behind a launch hook the server has no App: its host takes the events, and hands over those of a pull request the run
// claimed there (runner/wake-rows.ts), each cut down to the fields read here (handedNews). Who may wake the run is that
// host's to judge, so nothing here asks again. It hands the failed checks of a commit in one event of its own, `check_runs`.
// What the run is told is one line of names and links, each of a checked shape: never a title, a comment or any other
// words of whoever caused the event.
import { createHash } from "node:crypto";
import type { InputIssue } from "./errors.js";
import type { Rule } from "./trigger-accept.js";
import type { Source } from "./trigger-adapter.js";
import { isObject, type Json, unknownFields } from "./validate.js";

export type WatchedPull = { readonly repository: string; readonly number: number };

const SHA = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9-]{1,100}(\[bot\])?$/;
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];
const FAILED = ["failure", "timed_out", "startup_failure", "action_required"];
const REVIEWS: Readonly<Record<string, string>> = { approved: "approved it", changes_requested: "asked for changes", commented: "commented" };

const at = (value: unknown, ...path: string[]): unknown => path.reduce<unknown>((one, key) => (isObject(one) ? one[key] : undefined), value);
/** `value` when it is text, else "": what a body carries where a word belongs may be anything. */
const word = (value: unknown): string => (typeof value === "string" ? value : "");
/** A check's name as a line may carry it: its letters, digits and plain marks, 80 characters at most. */
const plain = (value: unknown): string => (typeof value === "string" ? value.replace(/[^\p{L}\p{N} .,()/:+_-]/gu, "").trim().slice(0, 80) : "") || "unnamed";
/** `value` when it is a link into `repository` on the host that names it. */
const linkIn = (value: unknown, repository: string): string | undefined => {
  const url = typeof value === "string" && value.length <= 500 && /^[\x21-\x7e]+$/.test(value) ? URL.parse(value) : null;
  return url?.protocol === "https:" && url.pathname.toLowerCase().startsWith(`/${repository.toLowerCase()}/`) && !/["<>]/.test(value as string) ? (value as string) : undefined;
};

/** What the name of a pull request's branch holds when the pull request is run `runId`'s own, for a host that has only the
 *  name to tell by: made from the run's id, which can't be read back from it. */
export const branchCode = (runId: string): string => createHash("sha256").update(`pull_request branch\n${runId}`).digest("hex").slice(0, 16);

export const samePull = (one: WatchedPull | undefined, other: WatchedPull): boolean =>
  one?.number === other.number && one.repository.toLowerCase() === other.repository.toLowerCase();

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

/** What `event` with the signed body `doc` says of `pull`, or undefined for nothing. `app`: the slug of this server's App;
 *  `judged`: whose review it is was judged before it came here. */
export function pullNews(pull: WatchedPull, event: string | undefined, doc: unknown, app: string | undefined, judged = false): PullNews | undefined {
  const repository = at(doc, "repository", "full_name");
  if (typeof repository !== "string" || repository.toLowerCase() !== pull.repository.toLowerCase()) return undefined;
  const action = at(doc, "action");
  const page = linkIn(at(doc, "pull_request", "html_url"), repository) ?? `${pull.repository}#${pull.number}`;
  if (event === "check_run") {
    const check = at(doc, "check_run") as Json | undefined;
    const pulls = at(check, "pull_requests");
    const mine = Array.isArray(pulls) ? pulls.find((one) => at(one, "number") === pull.number) : undefined;
    const head = at(check, "head_sha");
    if (action !== "completed" || !mine || typeof head !== "string" || !SHA.test(head) || at(mine, "head", "sha") !== head || !FAILED.includes(word(at(check, "conclusion")))) return undefined;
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
    const state = word(at(doc, "review", "state")).toLowerCase();
    const said = Object.hasOwn(REVIEWS, state) ? REVIEWS[state] : undefined;
    if (typeof login !== "string" || !LOGIN.test(login) || !said) return undefined;
    const bot = at(doc, "review", "user", "type") === "Bot";
    if (!judged && (bot ? app !== undefined && login.toLowerCase() === `${app.toLowerCase()}[bot]` : !TRUSTED.includes(word(at(doc, "review", "author_association"))))) return undefined;
    return { line: `A review: ${login} ${said}: ${linkIn(at(doc, "review", "html_url"), repository) ?? page}` };
  }
  return undefined;
}

/** What a wake's firing keeps of `news`: its line, and what the trigger engine reads of it. */
export const newsTold = (news: PullNews): [text: string, attrs: Record<string, string>] =>
  "moved" in news ? ["", { moved: news.moved }] : [news.line, { ...(news.head ? { head: news.head } : {}), ...(news.closed ? { closed: "true" } : {}) }];

/** The most failed checks one line names. */
const CHECKS_NAMED = 10;
/** The most a host hands over in one `check_runs` event, and the longest key of an event. */
export const CHECKS_HANDED = 100;
export const HANDED_KEY_MAX = 200;
const HANDED: Readonly<Record<string, readonly string[]>> = { pull_request_review: ["submitted"], check_runs: ["completed"], pull_request: ["closed", "synchronize"] };

/** One event a launch hook's host hands over (POST /runs/{run_id}/pull-request-events). `pull`: as the run's wake names it. */
export type HandedEvent = { readonly key: string; readonly pull: WatchedPull; readonly event: string; readonly doc: Json };

/** `body` read as a handed event, or what is wrong with it. Its fields are GitHub's own, those alone that are read here:
 *  one that carries more (a title, a review's text) is refused, so none is ever kept. */
export function handedEvent(body: Json): HandedEvent | { readonly issues: InputIssue[] } {
  const issues: InputIssue[] = [...unknownFields(body, ["key", "pull_request", "event", "body"])];
  const bad = (field: string, message: string) => void issues.push({ field, reason: "invalid", message });
  const only = (value: unknown, field: string, fields: readonly string[]): value is Json => {
    if (!isObject(value)) return bad(field, `${field} is an object.`), false;
    issues.push(...unknownFields(value, fields).map((one) => ({ ...one, field: `${field}.${one.field}` })));
    return true;
  };
  const { key, event } = body;
  if (typeof key !== "string" || key.length > HANDED_KEY_MAX || !/^[\x21-\x7e]+$/.test(key)) bad("key", `key names the event, the same each time it is sent: 1 to ${HANDED_KEY_MAX} printable characters.`);
  const pull = watchedPull(body.pull_request);
  if (!pull) bad("pull_request", 'pull_request is { repository: "owner/name", number }, as the run named it.');
  const actions = typeof event === "string" && Object.hasOwn(HANDED, event) ? HANDED[event] : undefined;
  if (!actions) bad("event", `event is one of ${Object.keys(HANDED).join(", ")}.`);
  const doc = body.body;
  const review = event === "pull_request_review";
  const checks = event === "check_runs";
  if (only(doc, "body", ["action", "repository", "pull_request", ...(review ? ["review"] : []), ...(checks ? ["check_runs"] : [])])) {
    if (actions && !actions.includes(word(doc.action))) bad("body.action", `the action of ${event} is ${actions.join(" or ")}.`);
    only(doc.repository, "body.repository", ["full_name"]);
    if (watchedPull({ repository: at(doc, "repository", "full_name"), number: 1 }) === undefined) bad("body.repository.full_name", "full_name is owner/name, as it is now.");
    if (only(doc.pull_request, "body.pull_request", ["number", "html_url", "merged", "head"]) && doc.pull_request.head !== undefined) only(doc.pull_request.head, "body.pull_request.head", ["sha"]);
    if (pull && at(doc, "pull_request", "number") !== pull.number) bad("body.pull_request.number", "number is that of pull_request.");
    if ((checks || doc.action === "synchronize") && !SHA.test(word(at(doc, "pull_request", "head", "sha")))) bad("body.pull_request.head.sha", "sha is the commit, 40 hex characters.");
    if (review && only(doc.review, "body.review", ["state", "html_url", "user"])) only(doc.review.user, "body.review.user", ["login", "type"]);
    if (checks) {
      const runs = doc.check_runs;
      if (!Array.isArray(runs) || runs.length === 0 || runs.length > CHECKS_HANDED) bad("body.check_runs", `check_runs lists the failed checks, 1 to ${CHECKS_HANDED}.`);
      else runs.forEach((one, index) => {
        if (only(one, `body.check_runs.${index}`, ["name", "conclusion", "html_url"]) && !FAILED.includes(word(one.conclusion))) bad(`body.check_runs.${index}.conclusion`, `conclusion is one of ${FAILED.join(", ")}.`);
      });
    }
  }
  return issues.length || !pull ? { issues } : { key: key as string, pull, event: event as string, doc: doc as Json };
}

/** What a handed event says of its pull request, or undefined for nothing. The repository is read by its name now, which
 *  its links are under; the wake keeps the name the run gave. */
export function handedNews({ pull, event, doc }: HandedEvent): PullNews | undefined {
  const now = { repository: String(at(doc, "repository", "full_name")), number: pull.number };
  if (event !== "check_runs") return pullNews(now, event, doc, undefined, true);
  const head = String(at(doc, "pull_request", "head", "sha"));
  const failed = (doc.check_runs as Json[]).map((one) => `"${plain(one.name)}" (${String(one.conclusion)})`).sort();
  const more = failed.length - CHECKS_NAMED;
  const link = linkIn(at(doc, "pull_request", "html_url"), now.repository);
  return { line: `${failed.length === 1 ? "One check" : `${failed.length} checks`} failed on commit ${head.slice(0, 12)}: ${failed.slice(0, CHECKS_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}: ${link ? `${link}/checks` : `${now.repository}#${now.number}`}`, head };
}
