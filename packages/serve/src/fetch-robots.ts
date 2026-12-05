// robots.txt for the pages a run fetches from a public host (web_fetch's reads, web_save's downloads). A run's first
// ROBOTS_FREE_PAGES new pages of a host go as asked: a run reading a few pages of a site is a reader. Past those, a page
// goes only where the host's robots.txt allows it for AgentRun (ROBOTS_TOKEN, the token FETCH_USER_AGENT names it by),
// or, where it names no group for AgentRun, for every crawler ("*"), as RFC 9309 reads it. A page it does not allow is
// refused unsent, in words that name robots.txt; the run goes on, and other pages and hosts are fetched as before.
//
// robots.txt is fetched through the public-host guard with AgentRun's User-Agent, once an origin (scheme, host and port)
// for each run's Robots, and kept ROBOTS_TTL_MS. A 4xx (none there, or none for us to read) allows every page, as RFC
// 9309 says. A host that does not answer it (a timeout, a 5xx, a refusal or a failure) is read as allowing every page too,
// and asked again after ROBOTS_RETRY_MS: a run's reading is never held because a site's robots.txt is down.
// Known limits: a redirect within one host is followed unasked (the host sent it); a host's first pages are counted by
// hostname, so each subdomain has its own; and the hosts and origins a run's Robots holds are bounded (ROBOTS_HOSTS_HELD),
// the oldest going first.
import type { GuardOptions, PublicFetch } from "@parcha/agentrun-web";
import { hostOf } from "@parcha/agentrun-web/server";

/** How many new pages of one host a run fetches before robots.txt is asked about the next. */
export const ROBOTS_FREE_PAGES = 10;
/** How long an answered robots.txt (a 2xx, or a 4xx: none) is kept. */
export const ROBOTS_TTL_MS = 60 * 60_000;
/** How long a robots.txt that was not answered (a timeout, a 5xx, a failure) is read as allowing every page. */
export const ROBOTS_RETRY_MS = 5 * 60_000;
/** How long a fetch of robots.txt may take, its redirects included. */
export const ROBOTS_TIMEOUT_MS = 5_000;
/** The most of a robots.txt read: RFC 9309 asks a crawler to parse at least 500 KiB. Rules past it are not read. */
export const ROBOTS_MAX_BYTES = 512 * 1024;
/** The most hosts (their first pages) and origins (their robots.txt) one run's Robots holds. */
export const ROBOTS_HOSTS_HELD = 1_000;
/** The product token a robots.txt names AgentRun by: FETCH_USER_AGENT's first word. */
export const ROBOTS_TOKEN = "AgentRun";
/** The most characters of a refused page's path its words quote. */
const PATH_SHOWN = 200;

/** One Allow or Disallow line of the group a robots.txt holds for a crawler: its path pattern, as normalised. */
export type RobotsRule = { readonly allow: boolean; readonly pattern: string };

/** `text`, percent-encoded as a URL's path is (each byte outside ASCII's printable range as %XX), as RFC 9309 compares
 *  paths: an escape of an unreserved character (a letter, a digit, `-`, `.`, `_` or `~`) read as that character, every
 *  other escape kept, in uppercase. A pattern and a path compare alike: `/%70rivate/` is `/private/`, `/a%2Fb` is not
 *  `/a/b`. */
function encodedPath(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    out += code > 0x20 && code < 0x7f ? char : [...new TextEncoder().encode(char)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  }
  return out.replace(/%[0-9a-f]{2}/gi, (escape) => {
    const char = String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    return /^[A-Za-z0-9._~-]$/.test(char) ? char : escape.toUpperCase();
  });
}

/** The rules of `text`, a robots.txt, for the crawler `token`: the groups whose user-agent line names it (its leading
 *  letters, `_` and `-`, compared without case: `AgentRun/2` names `AgentRun`), merged; where none does, the groups for
 *  "*", merged; where neither is, none (every page allowed). A group is its user-agent lines and the rules after them, up
 *  to the next user-agent line that follows a rule; a rule before any user-agent line, an empty Disallow, and any other
 *  line (Sitemap, Crawl-delay, a comment) are not rules. */
export function robotsRules(text: string, token: string = ROBOTS_TOKEN): RobotsRule[] {
  const named: RobotsRule[] = [];
  const everyone: RobotsRule[] = [];
  let agents: string[] = [];
  let rules: RobotsRule[] | undefined;
  let namesUs = false;
  const close = () => {
    if (rules && agents.some((agent) => agent === token.toLowerCase())) named.push(...rules);
    else if (rules && agents.includes("*")) everyone.push(...rules);
    if (rules) namesUs ||= agents.includes(token.toLowerCase());
  };
  for (const raw of text.replace(/^﻿/, "").split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (rules) {
        close();
        agents = [];
        rules = undefined;
      }
      agents.push(value === "*" ? "*" : (/^[A-Za-z_-]+/.exec(value)?.[0] ?? "").toLowerCase());
    } else if (key === "allow" || key === "disallow") {
      if (agents.length === 0) continue;
      rules ??= [];
      if (value !== "") rules.push({ allow: key === "allow", pattern: encodedPath(value) });
    }
  }
  // A group with user-agent lines and no rule after them yet is closed with none.
  rules ??= [];
  close();
  return namesUs ? named : everyone;
}

/** Whether `pattern` (a robots.txt path pattern: `*` any run of characters, a final `$` the path's end) matches the start
 *  of `path`, or all of it where it ends in `$`. Each literal piece is found in turn, leftmost first, so a pattern of many
 *  `*` costs a pass of the path, never a backtrack. */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const pieces = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  const first = pieces[0]!;
  if (!path.startsWith(first)) return false;
  if (pieces.length === 1) return !anchored || path.length === first.length;
  let at = first.length;
  for (let n = 1; n < pieces.length - 1; n++) {
    const found = path.indexOf(pieces[n]!, at);
    if (found < 0) return false;
    at = found + pieces[n]!.length;
  }
  const last = pieces.at(-1)!;
  if (!anchored) return path.indexOf(last, at) >= 0;
  return path.length - last.length >= at && path.endsWith(last);
}

/** Whether `rules` allow `path` (a URL's path and query, as parsed): the rule whose pattern matching it is longest decides,
 *  an Allow over a Disallow of the same length; with none matching, it is allowed. */
export function robotsAllows(rules: readonly RobotsRule[], path: string): boolean {
  const target = encodedPath(path);
  let best: RobotsRule | undefined;
  for (const rule of rules) {
    if (best && (rule.pattern.length < best.pattern.length || (rule.pattern.length === best.pattern.length && !rule.allow))) continue;
    if (matches(rule.pattern, target)) best = rule;
  }
  return best === undefined || best.allow;
}

/** The guard's resolver and fetch a check's fetch of robots.txt goes through (a test's fake network; none: the guard's). */
export type RobotsNet = Pick<GuardOptions, "lookup" | "fetchImpl">;
/** One run's robots.txt check: `check(url, net)` answers why a fetch of `url` is refused (the words, without "refused: "),
 *  or undefined where it may go. It never throws. */
export type Robots = { check(url: string, net?: RobotsNet): Promise<string | undefined> };
/** An origin's robots.txt as read: its rules for AgentRun, and until when they are kept. */
type Read = { rules: Promise<readonly RobotsRule[]>; until: number };

/** The words a page robots.txt does not allow is refused with. */
function refusalWords(host: string, path: string, free: number): string {
  const shown = path.length > PATH_SHOWN ? `${path.slice(0, PATH_SHOWN)}…` : path;
  return `${host}'s robots.txt does not allow ${ROBOTS_TOKEN} to fetch ${shown}, so it was not fetched. A run fetches its first ${free} new pages of a host as asked; past those, only pages the host's robots.txt allows. Pages it allows, and other hosts, are fetched as before.`;
}

/** A run's Robots: robots.txt fetched with `fetch` (the guard's, sending AgentRun's User-Agent), on the clock `now`, past
 *  `free` new pages of a host, at most `held` hosts and origins kept; `refused` called once for each origin whose
 *  robots.txt refuses a page, while it is kept (a log line, never naming the host or the URL). */
export function robotsFor({ fetch, now = Date.now, free = ROBOTS_FREE_PAGES, held = ROBOTS_HOSTS_HELD, refused }: { fetch: PublicFetch; now?: () => number; free?: number; held?: number; refused?: () => void }): Robots {
  /** Each host's first pages, by URL less its fragment: a page asked about again is counted once. */
  const firstPages = new Map<string, Set<string>>();
  const reads = new Map<string, Read & { logged?: true }>();
  const keep = <V>(map: Map<string, V>, key: string, value: V) => {
    map.delete(key);
    if (map.size >= held) map.delete(map.keys().next().value!);
    map.set(key, value);
  };
  /** The rules `origin`'s robots.txt gives AgentRun, and how long to keep them. */
  const readOf = async (robotsUrl: string, net: RobotsNet | undefined): Promise<{ rules: readonly RobotsRule[]; keep: number }> => {
    try {
      const answer = await fetch(robotsUrl, { ...net, signal: AbortSignal.timeout(ROBOTS_TIMEOUT_MS), maxBytes: ROBOTS_MAX_BYTES, cut: true });
      if (answer.status >= 200 && answer.status < 300) return { rules: robotsRules(answer.body ?? ""), keep: ROBOTS_TTL_MS };
      if (answer.status >= 400 && answer.status < 500) return { rules: [], keep: ROBOTS_TTL_MS };
      return { rules: [], keep: ROBOTS_RETRY_MS };
    } catch {
      return { rules: [], keep: ROBOTS_RETRY_MS };
    }
  };
  return {
    async check(url, net) {
      const host = hostOf(url);
      if (host === undefined) return undefined;
      const parsed = new URL(url);
      parsed.hash = "";
      let pages = firstPages.get(host);
      if (!pages) keep(firstPages, host, (pages = new Set()));
      if (pages.has(parsed.href)) return undefined;
      if (pages.size < free) {
        pages.add(parsed.href);
        return undefined;
      }
      const origin = `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ""}`;
      let read = reads.get(origin);
      if (!read || now() >= read.until) {
        const reading = readOf(new URL("/robots.txt", parsed).href, net);
        // Kept from the fetch's start, so the pages asked about while it runs wait on the one fetch.
        const started: Read = { rules: reading.then(({ rules }) => rules), until: Number.POSITIVE_INFINITY };
        keep(reads, origin, started);
        void reading.then(({ keep: ms }) => void (started.until = now() + ms));
        read = started;
      }
      const path = `${parsed.pathname || "/"}${parsed.search}`;
      if (robotsAllows(await read.rules, path)) return undefined;
      const kept = reads.get(origin);
      if (kept && !kept.logged) {
        kept.logged = true;
        refused?.();
      }
      return refusalWords(host, path, free);
    },
  };
}
