// A run's checkout of the pull request it was started for, made by the server before the first turn when the agent's
// definition says `checkout: pull_request` (a template's manifest sets it). The agent then starts with the repository at
// the pull request's head in `repo/` of its folder, its base and their merge base fetched beside it, and never holds the
// App's GitHub token: the fetch is the server's own, never a command of the agent's (a run whose operator opted in,
// `github: "operator"`, is handed its operator's token in its own commands' environment: operator-github.ts). Mode 2: one exec on the run's Workspace,
// Archil's serverless exec over the run's folder. Mode 1: a process on this machine in a private folder of its own, the
// repository then copied into the run's folder through its Workspace, so no command takes a path a computer sharing the
// folder could turn through a link (checkoutPlace). On an Archil region with no serverless
// exec (archil-settings.ts noExecRegionOf) the disk runs no command: the fetch runs in the run's computer, through its
// own exec, once it has mounted the run's folder (checkoutWhereNoExec), and a run with no such computer has none.
//
// Which computer that may be: only one this claim started (computer-for-claim.ts ClaimComputer.fresh), where nothing of
// the agent's has run yet, since the checkout comes before the run's first turn. A sandbox an earlier claim kept at its
// park and this claim took back, the agent's own computer (a persistent setting, shared by its runs) and a paired
// computer (a person's own machine) may already have run the agent's code: a process it left there can read a git's
// environment, and a program it put ahead of git on the PATH, or a hook, runs in the fetch. The server hands such a
// computer no GitHub token: no checkout is made in it, and the run and its timeline are told why up front.
//
// What it reads of the run: its first message's payload tag alone (github.ts githubPullOf), which the server wrote from a
// signed GitHub delivery: the repository, the pull request's number, its head and its base. Nothing else names a
// repository to fetch.
//
// The credential: an installation token of the server's GitHub App, minted for that one repository with
// {contents: "read"} alone, handed to the exec on its stdin (Archil's: a spill file deleted on every path; a computer's:
// process.write to the process's stdin), turned there into an Authorization header, scoped to GitHub's site, in the
// environment of the git calls that reach GitHub alone (GIT_PRELUDE `net`: the fetches, ls-remote). It is never in argv,
// the environment the exec starts with, any other git call's, .git/config, the remote's URL, the run's folder, an env
// the agent's commands get, or the log (it joins the run's redactor). No App, or one not installed on the repository:
// the fetch is anonymous, which a public repository answers. The token is revoked once the fetch is done (GitHub's
// DELETE /installation/token), and is never kept.
//
// Git there reads no system or global config (no filter, textconv or fsmonitor a machine's config could attach), copies
// no template at its init (an image's template hooks and config), runs no hook (core.hooksPath=/dev/null), fetches no
// tags and no submodules. Its fetches run in a repository it makes in this machine's own /tmp, never in the run's
// folder, so the one repository config they read is the one this exec wrote, and they verify TLS and go through no
// proxy; the repository moves into the run's folder once the header is gone (GIT_PRELUDE; in Mode 1 into the private
// folder, then copied, checkoutPlace). sh, git and the rest are
// found in /usr/bin and /bin first (checkoutEnv).
//
// What the run is told: one line in its system prompt, the checkout's facts, or why there is none and that the GitHub
// tools can read the change instead. A repository's checkout (`checkout: repository`) is the run's work and stays in its
// folder from claim to claim, edits and local commits with it (repoCheckout). A pull request's is removed when the claim
// lets go (spec-holds.ts), and made again by
// the next claim of the same run where that claim may make one: on a region with no exec, a claim that takes back a
// kept sandbox gets none, and a repo/ an earlier claim's removal left there is named as not its checkout.
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { NO_SHELL_WORDS } from "../archil-settings.js";
import { GITHUB_WEB, type GithubPull, githubPullOf, githubTargetOf } from "../github.js";
import { isObject } from "../validate.js";
import { COMMAND_MAX_MS } from "../workspace/archil-exec.js";
import { shellEnv } from "../workspace/hands.js";
import { localFolderOf, localWorkspace, localWriter } from "../workspace/local.js";
import { type ExecOptions, type ExecResult, isWorkspaceError, type Workspace } from "../workspace/workspace.js";
import { githubAppAccess } from "./github-app.js";
import type { GithubAppMint } from "./mcp-github.js";
import type { AdapterSpecDeps } from "./adapter-run-spec.js";

/** What an agent's revision keeps of its definition's `checkout` (validate.ts CHECKOUTS; `none` keeps nothing):
 *  `pull_request`, the pull request the run's GitHub event names; `repository`, the head of the default branch of the
 *  repository the run names (repoCheckout below). */
export type Checkout = "pull_request" | "repository";

/** The folder, in the run's own, the checkout lands in. */
export const CHECKOUT_DIR = "repo";
/** How long the whole checkout may take: inside Archil's exec bound, on either mode. */
export const CHECKOUT_MS = COMMAND_MAX_MS;
/** The commits each side is first fetched with, then deepened by (doubling) until the merge base is in: about 3,200
 *  commits back at most, past which the run is told there is no merge base and the base's diff is the two-dot one. A merge
 *  base found is taken only when no shallow edge lies outside its ancestry: a history cut short can show an older common
 *  commit (a long branch that merged an old side branch) while the path to the true merge base is cut off, so the fetch
 *  deepens until every edge is at or behind the merge base it found. Each fetch runs with git's auto maintenance off: a
 *  fetch otherwise starts a detached gc that writes into .git/objects while the checkout's removal deletes it. */
const DEPTH = 50;
const DEEPENS = 6;

/** The file in the checkout's .git naming the claim that made it: a removal takes only its own claim's checkout. */
const OWNER_FILE = "agentrun-claim";
/** The file in a checkout's .git written last, by a write of the server's own once the command that laid the checkout has
 *  answered, never by that command: a repository's checkout is kept for the run's next claim only with it (kept). One
 *  without it is unfinished, not confirmed, or not ours. */
const COMPLETE_FILE = "agentrun-complete";
/** The file in a checkout's .git its command writes last: every step was done, no more. It never makes a checkout one to
 *  keep: the server asks it only where the command answered with its time run out or an error, and then confirms. */
const LAID_FILE = "agentrun-laid";
/** The most folders a run's earlier repo/ is moved aside to (moveAside) that its folder keeps: past it, no checkout is
 *  made until the run clears them, so tampering can't fill its disk. None is ever deleted by the server. */
export const KEPT_ASIDE_MAX = 3;

/** The private repository a checkout fetches into (GIT_PRELUDE), in its machine's own /tmp, named by the claim's checkout
 *  id: a stop kills the exec's processes at once and no trap of the script's runs, so the checkout's removal takes it
 *  too. */
const PRIVATE_DIR = "/tmp/agentrun-checkout-";

/** The checkout's removal, one exec: $1 the folder, $2 the claim's checkout id. The private repository goes whatever is
 *  there; the folder only when its owner file names this claim. */
const REMOVAL_SCRIPT = `rm -rf -- "${PRIVATE_DIR}\${2:?}" || exit 1; [ "$(cat "\${1:?}/.git/${OWNER_FILE}" 2>/dev/null)" = "$2" ] || exit 0; rm -rf -- "\${1:?}"`;

/** What both scripts run once they have read the header: git with no system or global config and no prompt, and two ways
 *  to call it. `g`, every git call, pinned as source-sync's git is (source-sync/workspace.ts GIT): hooks off
 *  (core.hooksPath=/dev/null), no fsmonitor (core.fsmonitor=false: one a .git/config names runs at the checkout), no
 *  attributes file (core.attributesFile=/dev/null) and no transport (protocol.allow=never). Git's search for a
 *  repository stops at the folder the script started in (GIT_CEILING_DIRECTORIES), so no .git above it is read. `net`,
 *  a call that reaches GitHub (a fetch, ls-remote): `g`'s pins with the remote URL's own scheme allowed (GitHub's https)
 *  and no other, and the Authorization header in that one git's environment (GIT_CONFIG_COUNT, as prefix assignments
 *  to git itself, never to a function, where a shell may keep them). The header itself is a variable of the script's ($auth), never exported, so
 *  no other git call and nothing else the script runs carries it; the script empties it after its last fetch. An empty
 *  one: an anonymous fetch, no header at all. Every `net` call verifies TLS and goes through no proxy
 *  (http.sslVerify=true, and an empty http.proxy, which turns the proxy variables off too).
 *
 *  Then the private repository: the run's checkout folder is removed first (a fetch that fails leaves none), and the
 *  repository is made in a folder of this machine's own /tmp ($P, PRIVATE_DIR and the claim's checkout id, made new with
 *  mode 0700, removed on every exit the script sees, and by the checkout's removal after a stop), never in the run's
 *  folder. Every call that reaches GitHub runs there, so the one config git reads beside the command line's is the one
 *  this script wrote: nothing another writer of the run's folder puts in a .git/config there (a URL's own proxy or
 *  sslVerify, which beat a generic -c, or an insteadOf) decides where the header goes. Once the header is gone and the
 *  last fetch is done, `place` makes the run's checkout folder with the owner file in its .git, and the checkout and
 *  every later git call run as `pg`: on $P's repository (--git-dir), its files written into the run's folder. No git
 *  of the script reads the run's repo/.git, which another writer of the folder (a computer sharing it in Mode 2) can
 *  change at any time: a filter driver, a fsmonitor or a hook it names there never runs here. `land` then moves every
 *  file of $P's .git (refs, objects, the index, the shallow file) into it, with no gitdir file or core.worktree that
 *  points back at $P, and no git runs after it. The owner file is written before anything is checked out or moved:
 *  between two filesystems (/tmp and the run's mount) mv copies, then removes, and a copy cut short (a stop, the
 *  deadline, a full disk) leaves a folder the checkout's removal still knows as this claim's. */
/** GIT_PRELUDE's git calls, `g` and `net`, with git's environment pinned (described below): the agent's repository
 *  (agent-repo.ts) calls git the same way. */
// The computer may retain an account home from an earlier session. Git's helpers (including curl)
// must not discover user settings or credentials there even when Git itself ignores global config.
export const GIT_CALLS = `export HOME=/dev/null XDG_CONFIG_HOME=/dev/null
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1
g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never "$@"; }
net() {
  if [ -n "\${auth:-}" ]; then GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$scope.extraheader" GIT_CONFIG_VALUE_0="$auth" git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never -c "protocol.\${url%%:*}.allow=always" -c http.sslVerify=true -c http.proxy= "$@"
  else g -c "protocol.\${url%%:*}.allow=always" -c http.sslVerify=true -c http.proxy= "$@"; fi
}`;
const GIT_PRELUDE = `${GIT_CALLS}
here=$(pwd) || exit 10
export GIT_CEILING_DIRECTORIES="$here"
rm -rf "\${dir:?}" || exit 10
# A prior attempt cut short can leave this claim's private directory behind.
P=${PRIVATE_DIR}$claim
rm -rf "$P" && mkdir -m 700 "$P" || exit 10
trap 'rm -rf "$P"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
g init -q --template= "$P" >/dev/null 2>&1 && cd "$P" && g remote add origin "$url" || exit 10
place() { cd "$here" && rm -rf "\${dir:?}" && mkdir -p "$dir/.git" && printf '%s\\n' "$claim" > "$dir/.git/${OWNER_FILE}" && cd "$dir"; }
pg() { g --git-dir="$P/.git" "$@"; }
land() { mv "$P/.git"/* .git/; }`;

/** The checkouts' environment (each exec's, its removal's too): the run's shell's (shellEnv), its PATH with /usr/bin and
 *  /bin first, so sh, git and every program the scripts run are the system's own, never one a folder ahead of them on
 *  the run's PATH holds (/usr/local/bin, which an image or an agent with root can fill). A PATH and not absolute names:
 *  it covers every program the scripts run, not git alone, and a machine whose git is elsewhere (Homebrew's on a Mac)
 *  still finds it after them. The box's image and the vendors' Debian images have both in /usr/bin. */
export function checkoutEnv(): Readonly<Record<string, string>> {
  const env = shellEnv();
  const rest = (env.PATH ?? "").split(":").filter((dir) => dir !== "" && dir !== "/usr/bin" && dir !== "/bin");
  return { ...env, PATH: ["/usr/bin", "/bin", ...rest].join(":") };
}

/** The exec's script: $1 the remote's URL (no credential), $2 the head, $3 the base (or empty), $4 the folder, $5 the
 *  URL prefix the header is for, $6 this claim's checkout id (written to .git/${OWNER_FILE}). Its stdin's first line is
 *  an Authorization header, or empty for an anonymous fetch. Its exit codes name the step that failed (10 the folder, 11 the fetch, 12 the checkout); on success it prints the merge
 *  base, empty when none was found. */
const SCRIPT = `set -u
url=$1 head=$2 base=$3 dir=$4 scope=$5 claim=$6
IFS= read -r auth || true
${GIT_PRELUDE}
fetch() { net -c maintenance.auto=false -c gc.auto=0 fetch -q --no-tags --no-recurse-submodules origin "$@" "$head" \${base:+"$base"}; }
fetch --depth=${DEPTH} || exit 11
mb=
settled() {
  [ -n "$mb" ] || return 1
  [ -s .git/shallow ] || return 0
  while IFS= read -r edge; do g merge-base --is-ancestor "$edge" "$mb" 2>/dev/null || return 1; done < .git/shallow
}
if [ -n "$base" ]; then
  n=${DEPTH} i=0
  while :; do
    mb=$(g merge-base "$base" "$head" 2>/dev/null) || mb=
    settled && break
    [ "$i" -lt ${DEEPENS} ] || { mb=; break; }
    fetch --deepen=$n || exit 11
    n=$((n * 2)) i=$((i + 1))
  done
fi
auth=
g update-ref refs/pr/head "$head" || exit 12
if [ -n "$base" ]; then g update-ref refs/pr/base "$base" || exit 12; fi
if [ -n "$mb" ]; then g update-ref refs/pr/merge-base "$mb" || exit 12; fi
place || exit 10
pg --work-tree=. -c advice.detachedHead=false checkout -q --detach "$head" || exit 12
land || exit 10
printf '%s\\n' "$mb"
`;

/** What the checkout gives the run's claim: the line its system prompt carries, and its removal. */
export interface PrCheckout {
  /** One line for the run's system prompt: where the checkout is and what it holds, or why there is none. */
  readonly note: string;
  /** The checkout removed from the run's folder: at the claim's release. A failure throws, for the release to log. */
  end(): Promise<void>;
}

export interface PrCheckoutOptions {
  /** The run's Workspace, whose exec runs the fetch. */
  readonly workspace: Workspace;
  /** The run's first input (its launch's): its payload tag names the pull request. */
  readonly input: unknown;
  /** Whether a github trigger started the run (its launch's inputOrigin): only then is its payload tag the server's own,
   *  and read. Anyone may write the tag's text into a run of their own. */
  readonly fromGitHub?: boolean;
  /** The server's GitHub App mint, when it has an App the runner can open (a run in a workspace's refuses, in the words
   *  the run is told): none, the fetch is anonymous. */
  readonly mint?: GithubAppMint;
  /** The token revoked at GitHub once the fetch is done: best effort, a failure leaves it to its hour. */
  readonly revoke?: (token: string) => Promise<void>;
  /** Each secret the checkout holds (the token, its header), handed to the run's redactor before it is used. */
  readonly hold?: (secrets: readonly string[]) => void;
  /** GitHub's site, where the repository is fetched from: a test's own (a folder of bare repositories, or a git server
   *  on loopback). Absent, https://github.com. */
  readonly web?: string;
  /** Ends the fetch at once: the claim's signal, aborted by a person's stop too. The checkout's removal is handed to
   *  `held` before the fetch starts, so a fetch cut short leaves its folder to the claim's release. */
  readonly signal?: AbortSignal;
  /** The checkout's removal, given the moment the fetch starts (the spec's holds), so whatever ends the claim removes it. */
  readonly held?: (part: { end(): Promise<void> }) => void;
  readonly timeoutMs?: number;
}

const noCheckout = (note: string): PrCheckout => ({ note, end: async () => {} });

/** The words of a failed exec, with the secrets cut and its last lines kept. */
export const tail = (text: string, secrets: readonly string[]): string => {
  let cut = text;
  for (const secret of secrets) cut = cut.split(secret).join("[redacted]");
  const lines = cut.trim().split("\n").filter(Boolean);
  return lines.slice(-3).join(" / ").slice(0, 400);
};

/** Where a claim's checkout script runs, and how its repository reaches the run's folder and leaves it.
 *
 *  Mode 2 (the run's folder on a disk, its exec Archil's or a fresh computer's): the script runs in the run's folder, and
 *  its removal is REMOVAL_SCRIPT, both through the Workspace's exec, as before.
 *
 *  Mode 1 (the run's folder on this machine, which a computer the claim did not start may share and change while the
 *  checkout runs: a sandbox kept through a wait is a normal resume): no command takes a path under the run's folder. The
 *  script runs whole (its fetches, its checkout and land) in a private folder of this machine's own (mkdtemp, mode 0700,
 *  the server's user's). Then `place` copies it into `repo/` through the run's Workspace, which follows no link
 *  (workspace/local.ts): the owner file first, then .git, then the tree, each file a regular one (executable where git
 *  made it so, a link of the tree as a file of its target's words, with core.symlinks false in the copied config so git
 *  reads it as git on a machine with no links would), and the private folder goes. Its removal reads the owner file and
 *  removes `repo/` through the Workspace too. */
type CheckoutPlace = {
  run(argv: readonly string[], options: ExecOptions): Promise<ExecResult>;
  /** Cut short by `signal` (its reason thrown) or past `deadline` (ms since the epoch), checked before each entry: what it
   *  had copied is removed through the Workspace before it throws. */
  place(signal: AbortSignal | undefined, deadline: number): Promise<void>;
  /** The checkout marked whole (COMPLETE_FILE), once `run` and `place` have answered: a write of its own, whose failure
   *  leaves the checkout unconfirmed. In Mode 1 `place` has written it already. */
  confirm(): Promise<void>;
  removal(): Promise<void>;
};

/** The copy's words for a deadline it passed. */
class CopyTimedOut extends Error {}

function checkoutPlace(workspace: Workspace, claim: string, secrets: readonly string[]): CheckoutPlace {
  const folder = localFolderOf(workspace);
  const write = localWriter(workspace);
  if (folder === undefined || write === undefined) {
    return {
      run: (argv, options) => workspace.exec(argv, options),
      place: async () => {},
      confirm: () => workspace.write(`${CHECKOUT_DIR}/.git/${COMPLETE_FILE}`, `${claim}\n`),
      removal: async () => {
        const result = await workspace.exec(["sh", "-c", REMOVAL_SCRIPT, "sh", CHECKOUT_DIR, claim], { env: checkoutEnv(), timeoutMs: CHECKOUT_MS });
        if (result.code !== 0) throw new Error(`the run's ${CHECKOUT_DIR}/ checkout could not be removed (exit ${result.code ?? result.signal}): ${tail(result.stderr, secrets)}`);
      },
    };
  }
  let made: string | undefined;
  const privateGone = async (): Promise<void> => {
    if (made !== undefined) await rm(made, { recursive: true, force: true });
    // The script's own private repository ($P), which its trap removes unless a stop killed it first.
    await rm(`${PRIVATE_DIR}${claim}`, { recursive: true, force: true });
  };
  const copy = async (from: string, rel: string, cut: () => void): Promise<void> => {
    const names = (await readdir(join(from, rel))).sort((a, b) => (a === ".git" ? -1 : b === ".git" ? 1 : a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      cut();
      const child = rel === "" ? name : `${rel}/${name}`;
      if (child === `.git/${OWNER_FILE}` || child === `.git/${COMPLETE_FILE}` || child === `.git/${LAID_FILE}`) continue;
      const at = await lstat(join(from, child));
      if (at.isDirectory()) {
        await workspace.mkdir(`${CHECKOUT_DIR}/${child}`);
        await copy(from, child, cut);
      } else if (at.isFile()) await write(`${CHECKOUT_DIR}/${child}`, await readFile(join(from, child)), { executable: (at.mode & 0o100) !== 0 });
      // A link the tree holds lands as a plain file of its target's words, as git's core.symlinks false checks one out.
      else if (at.isSymbolicLink()) await write(`${CHECKOUT_DIR}/${child}`, await readlink(join(from, child)));
      else throw new Error(`${child} in the checkout is neither a file nor a folder`);
    }
  };
  const removal = async (): Promise<void> => {
    await privateGone();
    // Only this claim's checkout: an owner file that is not there, not a file, behind a link or naming another claim
    // leaves the folder as it is.
    const owner = await workspace.read(`${CHECKOUT_DIR}/.git/${OWNER_FILE}`).then((bytes) => Buffer.from(bytes).toString("utf8").trim(), (error: unknown) => {
      if (isWorkspaceError(error) && error.code !== "UNAVAILABLE" && error.code !== "TIMEOUT") return undefined;
      throw error;
    });
    if (owner === claim) await workspace.remove(CHECKOUT_DIR, { recursive: true, force: true });
  };
  return {
    run: async (argv, options) => {
      // A checkout run again (a failed borrow) drops the first attempt's folder.
      if (made !== undefined) await rm(made, { recursive: true, force: true });
      made = await mkdtemp(join(tmpdir(), "agentrun-checkout-"));
      return localWorkspace(made).exec(argv, options);
    },
    place: async (signal, deadline) => {
      if (made === undefined) throw new Error("the checkout made no repository to place");
      const from = join(made, CHECKOUT_DIR);
      const cut = (): void => {
        signal?.throwIfAborted();
        if (Date.now() > deadline) throw new CopyTimedOut("the copy into the run's folder ran past the checkout's time");
      };
      try {
        // The copied repository keeps checking symlinks out as plain files, as its tree was.
        await appendFile(join(from, ".git", "config"), "[core]\n\tsymlinks = false\n");
        cut();
        await workspace.remove(CHECKOUT_DIR, { recursive: true, force: true });
        await workspace.mkdir(`${CHECKOUT_DIR}/.git`);
        // The owner file before anything else: a copy cut short leaves a folder the removal still knows as this claim's.
        await workspace.write(`${CHECKOUT_DIR}/.git/${OWNER_FILE}`, `${claim}\n`);
        await copy(from, "", cut);
        cut();
        // Last, once the tree and its git state are whole: a copy cut before this leaves a checkout no claim keeps.
        await workspace.write(`${CHECKOUT_DIR}/.git/${COMPLETE_FILE}`, `${claim}\n`);
      } catch (error) {
        // A copy stopped or past its time leaves no half repo/: what it copied goes now, as this claim's.
        if (signal?.aborted || error instanceof CopyTimedOut) await removal().catch(() => {});
        throw error;
      } finally {
        await privateGone();
      }
    },
    confirm: async () => {},
    removal,
  };
}

/** The checkout placed in the run's folder (CheckoutPlace.place), or why it could not be: a stop's throw goes on. */
async function placedOr(where: CheckoutPlace, signal: AbortSignal | undefined, deadline: number, secrets: readonly string[]): Promise<string | undefined> {
  try {
    await where.place(signal, deadline);
    return undefined;
  } catch (error) {
    if (signal?.aborted) throw error;
    return `it could not be copied into the run's ${CHECKOUT_DIR}/ folder: ${tail(String((error as Error)?.message ?? error), secrets)}`;
  }
}

/** The pull request `options.input` names, checked out in the run's folder at its head. Never throws for a checkout that
 *  could not be made: the run is told why, and reads the change some other way. */
export async function prCheckout(options: PrCheckoutOptions): Promise<PrCheckout> {
  const { workspace } = options;
  const pull = githubPullOf(isObject(options.input) ? options.input.content : options.input, { payload: options.fromGitHub === true });
  if (!pull) return noCheckout("No checkout was made: this run was not started by a GitHub pull request event, so there is no repo/ folder. Read the change through the GitHub tools if you have them.");
  const web = (options.web ?? GITHUB_WEB).replace(/\/+$/, "");
  const name = `${pull.repo}#${pull.number}`;

  // The token: the App's, for this repository alone, contents read alone. None (no App, a run in a workspace, not
  // installed, GitHub said no): the fetch is anonymous, and the words say which, in case the repository is private.
  let token: string | undefined;
  let anonymous = "";
  if (options.mint) {
    try {
      const got = await options.mint({ repo: pull.repo, ...(pull.installation !== undefined ? { installation: pull.installation } : {}) }, { contents: "read" });
      if (got.ok) token = got.token;
      else anonymous = got.reason === "not_installed" ? `the GitHub App is not installed on ${pull.repo}` : got.message;
    } catch (error) {
      anonymous = `GitHub did not make a token (${(error as Error)?.message ?? error})`;
    }
  } else anonymous = "this server has no GitHub App";
  const header = token ? `Authorization: Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}` : "";
  const secrets = token ? [token, header, header.slice("Authorization: Basic ".length)] : [];
  if (secrets.length) options.hold?.(secrets);

  // This claim's checkout, by an id of its own: a claim that lost its lease and lets go late removes only the folder it
  // made, never the one a later claim of the run is fetching or reading (that claim's fetch replaces a stale one itself).
  const claim = randomUUID();
  const where = checkoutPlace(workspace, claim, secrets);
  const removal = where.removal;
  const failed = async (why: string): Promise<PrCheckout> => {
    // What a failed fetch left (a half folder) goes now: the run is told there is none.
    await removal().catch(() => {});
    return noCheckout(`The pull request ${name} could not be checked out (${why}), so there is no ${CHECKOUT_DIR}/ folder: read the change through the GitHub tools (its diff, and each file at the head sha ${pull.head}).`);
  };

  // From here a folder may exist: its removal is the claim's to run, whatever ends it.
  options.held?.({ end: removal });
  // The fetch and the copy into the run's folder share the checkout's time.
  const deadline = Date.now() + (options.timeoutMs ?? CHECKOUT_MS);
  let result;
  try {
    result = await where.run(
      ["sh", "-c", SCRIPT, "sh", `${web}/${pull.repo}.git`, pull.head, pull.base ?? "", CHECKOUT_DIR, `${web}/`, claim],
      { env: checkoutEnv(), stdin: Buffer.from(`${header}\n`, "utf8"), secretStdin: true, timeoutMs: options.timeoutMs ?? CHECKOUT_MS, ...(options.signal ? { signal: options.signal } : {}) },
    );
  } catch (error) {
    // Cut short (a stop, a lost claim): the claim's release removes what the fetch made (`held`).
    if (options.signal?.aborted) throw error;
    return failed(`the fetch could not run: ${tail(String((error as Error)?.message ?? error), secrets)}`);
  } finally {
    // The fetch is the token's one use: it goes now, not in an hour. A runner killed mid-fetch (kill -9, out of memory)
    // never gets here, and nothing revokes it later: the token, contents read on this one repository, lives until it
    // expires, within its hour, and the fetch's git in the computer holds it in its environment until it ends.
    if (token && options.revoke) await options.revoke(token).catch(() => {});
  }
  if (result.timedOut) return failed(`the fetch took more than ${Math.round((options.timeoutMs ?? CHECKOUT_MS) / 1000)} s`);
  if (result.code !== 0) {
    const step = result.code === 10 ? "its folder could not be made" : result.code === 11 ? `${web}/${pull.repo} did not give its commits${token ? "" : `, fetched with no token: ${anonymous}`}` : result.code === 12 ? "its head could not be checked out" : `git ended with ${result.code ?? result.signal}`;
    const said = tail(result.stderr, secrets);
    return failed(said ? `${step}: ${said}` : step);
  }
  const placed = await placedOr(where, options.signal, deadline, secrets);
  if (placed !== undefined) return failed(placed);
  const mergeBase = Buffer.from(result.stdout).toString("utf8").trim();
  return { note: checkoutNote(pull, /^[0-9a-f]{40}$/.test(mergeBase) ? mergeBase : undefined), end: removal };
}

/** The line a run with a checkout is told. */
function checkoutNote(pull: GithubPull, mergeBase: string | undefined): string {
  const base = pull.base === undefined
    ? "Its base was not named by the event, so only the head is there."
    : mergeBase === undefined
      ? `Its base ${pull.base} is fetched too (ref pr/base), but no merge base was found within ${DEPTH * 2 ** DEEPENS} commits: diff against pr/base.`
      : `Its base ${pull.base} (ref pr/base) and their merge base ${mergeBase} (ref pr/merge-base) are fetched too: read the change with \`git diff pr/merge-base pr/head\`.`;
  return `The pull request ${pull.repo}#${pull.number} is checked out in ${CHECKOUT_DIR}/, detached at its head ${pull.head} (ref pr/head), by the server before this run began. ${base} It is a shallow clone, and no credential is kept in it.`;
}

/** The checkout a claim's spec makes (the pi and the CLI spec alike) for its launch: the server's GitHub App opened as the
 *  MCP step opens it (github-app.ts, its payload tag read only for a github trigger's run), its secrets held by the run's redactor `redact`, its removal by the spec's holds (`held`) from the
 *  moment the fetch starts, and `signal` (the claim's, a person's stop included) ending the fetch. `kind` is the revision's
 *  checkout: the pull request the run's event names, or the repository the run names (repoCheckout). `run`: the claim's
 *  run; one in a workspace fetches with no token (github-app.ts). */
export async function prCheckoutForClaim(
  deps: Pick<AdapterSpecDeps, "store" | "sealKey" | "githubApi" | "githubWeb">,
  run: string,
  workspace: Workspace,
  launch: { readonly input: unknown; readonly repo?: string | undefined; readonly inputOrigin?: { readonly kind: string; readonly source?: string } | undefined; /** The run can push its branch (RepoCheckoutOptions.push). */ readonly push?: boolean },
  /** `enters`: a token about to go into the run's computer (archil-claim.ts), awaited before it is handed on. */
  redact: { hold(values: readonly string[]): void; enters?: (values: readonly string[]) => Promise<void> },
  signal?: AbortSignal,
  held?: (part: { end(): Promise<void>; needsNewComputer?: true }) => void,
  kind: Checkout = "pull_request",
  warm = true,
): Promise<PrCheckout> {
  const fromGitHub = launch.inputOrigin?.kind === "trigger" && launch.inputOrigin.source === "github";
  const access = await githubAppAccess(deps.store, deps.sealKey, launch.input, { run, ...(deps.githubApi ? { api: deps.githubApi } : {}), fromGitHub, hold: (values) => redact.hold(values), ...(launch.repo !== undefined ? { repo: launch.repo } : {}) });
  const common = { workspace, input: launch.input, fromGitHub, ...(access ? { mint: async (...to: Parameters<typeof access.mint>) => {
    const minted = await access.mint(...to);
    if (minted.ok) await redact.enters?.([minted.token]);
    return minted;
  } } : {}), ...(access?.revoke ? { revoke: access.revoke } : {}), hold: (secrets: readonly string[]) => redact.hold(secrets), ...(deps.githubWeb ? { web: deps.githubWeb } : {}), ...(signal ? { signal } : {}), ...(held ? { held } : {}) };
  // A repository's checkout borrows from the repository's warm copy on the run's Archil disk where the fetch runs on it
  // (Archil's exec): never in Mode 1 (warmCopyOf), nor in a computer, whose exec mounts nothing else. It is made on the
  // run's own branch either way.
  if (kind === "repository") return repoCheckout({ ...common, ...(launch.repo !== undefined ? { repo: launch.repo } : {}), branch: `agentrun/${run}`, ...(launch.push ? { push: true } : {}), ...(warm ? { warm: (repo, scope) => warmCopyOf(workspace, repo, scope) } : {}) });
  return prCheckout({ ...common, ...(held ? { held: (part) => held({ end: () => part.end(), needsNewComputer: true }) } : {}) });
}

/** A claim's checkout on a Mode 2 server whose Archil region has no serverless exec (archil-settings.ts
 *  noExecRegionOf), where the disk runs no command (its every exec answers "Exec is not enabled"): made as
 *  prCheckoutForClaim makes it, the same script and the token on its stdin, in the run's computer through its own exec,
 *  once it has mounted the run's folder (`mounted.workspace`: the run's Workspace attached to it, run-tools.ts
 *  RunTools.workspace where the run's shell is the computer's), and only where this claim started that computer
 *  (`mounted.fresh`: ClaimComputer.fresh; the header comment says why). The mount holds the disk's write delegation, and
 *  the fetch writes through it. With no computer that mounts the folder, or one this claim did not start, none is made
 *  and no token minted: the run is told why, and `say` puts it on its timeline (with no computer, the fix: a sandbox
 *  computer). With a computer this claim did not start, the run is also told that a repo/ there, if there is one, is
 *  not this claim's checkout (an earlier claim's, its removal failed) and may be stale. */
export async function checkoutWhereNoExec(
  deps: Parameters<typeof prCheckoutForClaim>[0],
  run: string,
  mounted: { readonly workspace: Workspace; readonly fresh: boolean } | undefined,
  launch: Parameters<typeof prCheckoutForClaim>[3],
  redact: Parameters<typeof prCheckoutForClaim>[4],
  signal: AbortSignal | undefined,
  held: (part: { end(): Promise<void>; needsNewComputer?: true }) => void,
  kind: Checkout,
  say?: (words: string) => void,
): Promise<PrCheckout> {
  if (mounted?.fresh) return prCheckoutForClaim(deps, run, mounted.workspace, launch, redact, signal, held, kind, false);
  const instead = kind === "pull_request" ? "Read the change through the GitHub tools if you have them." : "Read it through the GitHub tools if you have them, else say that you could not read it.";
  const where = `${NO_SHELL_WORDS}, so the server checks a repository out only in a computer that mounts the run's folder`;
  if (mounted) {
    // The computer may have run the agent's code (a kept sandbox, the agent's own, a paired one): no token goes into it.
    const why = `${where}, and the run's computer is not one this claim started (a sandbox kept through a wait, the agent's own computer or a paired one): it may already have run the agent's code, so the server hands it no GitHub token`;
    say?.(`No checkout in repo/: ${why}.`);
    // A repo/ there now can only be an earlier claim's checkout whose removal at its release failed: the run is told so
    // either way, with no look at the folder (a computer's stat has no deadline of its own).
    // A repository's repo/ there is the run's own, kept from an earlier claim (repoCheckout); a pull request's is one whose
    // removal at its release failed.
    const there = kind === "repository" ? `is the run's own checkout from an earlier claim, as it was left, with its edits` : `is not this claim's checkout: an earlier claim's, whose removal failed, so it may be stale`;
    return noCheckout(`No checkout was made: ${why}. A ${CHECKOUT_DIR}/ folder in the run's folder, if there is one, ${there}. ${instead}`);
  }
  say?.(`No checkout in repo/: ${where}, and this run has none. Give the agent a sandbox computer to get its checkout.`);
  return noCheckout(`No checkout was made, so there is no ${CHECKOUT_DIR}/ folder: ${where}, and this run has none. ${instead}`);
}

/** The file in the checkout's .git that lists its files, one path a line (git ls-tree), so an agent with `read` and no
 *  shell can still find what to open. */
export const FILE_LIST = "agentrun-files";

/** The file in a warm copy (WarmCopy) naming the commit its objects were last refreshed to: a hint for the next fetch's
 *  negotiation alone, never trusted for what a run checks out. */
const WARM_TIP = "agentrun-tip";
/** The file in a warm copy naming the time bound a build of it ran out of, and when: a later build with no more time
 *  than that is skipped for WARM_SLOW_S, so a repository too big to copy never slows each run's start. A hint alone. */
const WARM_SLOW = "agentrun-slow";
const WARM_SLOW_S = 7 * 24 * 3600;
/** Past this many packs (each refresh adds one) a warm copy is made again from a full fetch: a bound on its files,
 *  never a repack run in it. */
export const WARM_PACKS = 24;
/** The most seconds a checkout spends building or refreshing a warm copy, after the run's checkout has landed: half of
 *  what is left of the checkout's time, and never more than this. */
export const WARM_MAX_S = 120;
/** The copy step's private folder, its claim's id after it (COPY_SCRIPT). */
const WARM_TMP = "/tmp/agentrun-warm-";
/** How long the copy step's exec waits for another run's hold on the copy's folder on Archil before it is busy. */
export const COPY_WAIT_MS = 2_000;
/** How long the checkout's exec waits for another run's hold on the copy's folder on Archil before the checkout runs
 *  again with no copy. Only the time it really waits is spent: the checkout's command keeps its whole time either way. */
export const BORROW_WAIT_MS = 5_000;
/** The share of the checkout's time the borrow's own steps may take, the borrowing fetch from GitHub and the check of
 *  what it brought (REPO_SCRIPT's watchdog, one deadline for both), before the checkout drops the copy and fetches one deep
 *  with none, given its whole time again. The steps after them (the checkout of the tree, its listing, the move into the
 *  run's folder) are a plain checkout's too, and have the rest of the exec's time. */
export const BORROW_SHARE = 0.25;
/** The borrow's own steps' seconds (REPO_SCRIPT's $7): 0 when the checkout's time is too short for a borrow of a second,
 *  and then the checkout borrows nothing. */
const borrowCap = (budget: number): number => Math.floor((budget * BORROW_SHARE) / 1000);
/** Where an Archil exec mounts a warm copy (ExecOptions.mounts). */
const WARM_MOUNT = "warm";

/** A copy's file read with no wait: a FIFO there (a writer of the disk's) answers nothing at once, never holds the read. */
const READ_NOWAIT = `rd() { [ -f "$1" ] && [ ! -L "$1" ] && dd if="$1" bs=200 count=1 iflag=nonblock 2>/dev/null | head -n 1 | tr -d '\\n'; }`;

/** The warm copy's build or refresh, an exec of its own run once the run's checkout is in its folder (repoCheckout), so
 *  it never costs the run its checkout or the time to copy it there: $1 the remote's URL, $2 the URL prefix the header
 *  is for, $3 the copy, $4 build or refresh (refresh: the run's checkout borrowed the copy and it held), $5 its time in
 *  seconds, $6 what the copy's real path must end with (Mode 1: repos/<owner>/<name>.warm; empty on Archil, where the
 *  copy is the exec's mount), $7 this claim's checkout id. Its stdin's first line is the Authorization header, or empty.
 *  Prints one line, "copy <what became of it>".
 *   - The copy and every folder above it up to repos/ must be real folders, never links; the script then enters it once
 *     (cd -P), checks where it landed, and from there names only paths inside it, so a link swapped in later moves
 *     nothing elsewhere.
 *   - One checkout at a time, under a lock folder in it; a held lock leaves the copy as it is (busy), and one older than
 *     the longest a copy step takes (a run cut short in it) is let go.
 *   - A build that ran out of no less time within WARM_SLOW_S (WARM_SLOW) is skipped.
 *   - The fetch is the whole default branch, into a private repository of the exec's own (borrowing, on a refresh,
 *     through private links to the copy's packs and indexes alone, so only what is new comes), stopped at its time; then
 *     that repository's packs are copied in, each under a temporary name and renamed, a build beside the old copy and
 *     swapped in. Every file the step writes in the copy (a pack, its index, the tip, the slow mark) is made fresh under a
 *     name of its own (mktemp, which refuses a name already there, a link included) and renamed into place, so a link
 *     planted at any name it writes is replaced, never written through. Nothing of git runs in the copy; the token is in that one fetch's environment alone. No program of
 *     the exec's machine beyond sh, git and coreutils is needed. */
export const COPY_SCRIPT = `set -u
url=$1 scope=$2 warm=$3 how=$4 bound=$5 suffix=\${6:-} claim=$7
IFS= read -r auth || true
${GIT_CALLS}
${READ_NOWAIT}
say() { printf 'copy %s\\n' "$1"; exit 0; }
# A file of the copy written as a fresh one (mktemp: it refuses a name already there, a link included) and renamed into
# place (mv -T: a rename replaces a link, never writes through it), so a link planted at any name it writes moves nothing.
put() { t=$(mktemp "./.$2.XXXXXX") && chmod 644 "$t" && printf '%s\\n' "$1" > "$t" && mv -f -T "$t" "$2" || { rm -f "$t"; return 1; }; }
[ "$bound" -ge 1 ] 2>/dev/null || say no-time
real() { for p in "$warm" "\${warm%/*}" "\${warm%/*/*}"; do [ ! -L "$p" ] || return 1; done; }
real && mkdir -p "$warm" 2>/dev/null && real || say refused
cd -P "$warm" 2>/dev/null || say refused
here=$(pwd -P) || say refused
if [ -n "$suffix" ]; then case "$here" in */"$suffix") ;; *) say refused ;; esac; fi
[ ! -L objects ] && [ ! -L objects/pack ] || say refused
if [ "$how" = build ]; then
  was=$(rd ${WARM_SLOW}); at=\${was#* }; was=\${was%% *}
  case "$was$at" in *[!0-9]*|"") ;; *) [ "$bound" -le "$was" ] && [ $(( $(date +%s) - at )) -lt ${WARM_SLOW_S} ] && say skipped ;; esac
fi
[ -z "$(find .lock -maxdepth 0 -mmin +${Math.ceil(WARM_MAX_S / 60) + 2} 2>/dev/null)" ] || rmdir .lock 2>/dev/null
mkdir .lock 2>/dev/null || say busy
T=${WARM_TMP}$claim
trap 'rm -rf "$T"; rmdir "$here/.lock" 2>/dev/null' EXIT
trap 'exit 143' TERM HUP INT
rm -rf "$T" && mkdir -m 700 "$T" || say failed
W=$T/w B=$T/borrow
g init -q --template= "$W" >/dev/null 2>&1 && g --git-dir="$W/.git" remote add origin "$url" || say failed
if [ "$how" = refresh ]; then
  rm -f objects/pack/.pack-*.pack.?????? objects/pack/.pack-*.idx.?????? || say failed
  have=$(rd ${WARM_TIP})
  mkdir -p "$B/pack" || say failed
  for f in objects/pack/*.pack; do
    i=\${f%.pack}.idx
    [ -f "$f" ] && [ ! -L "$f" ] && [ -f "$i" ] && [ ! -L "$i" ] || continue
    ln -s "$here/$f" "$B/pack/\${f##*/}" && ln -s "$here/$i" "$B/pack/\${i##*/}" || say failed
  done
  printf '%s\\n' "$B" > "$W/.git/objects/info/alternates" && g --git-dir="$W/.git" -c core.alternateRefsCommand=true update-ref refs/warm/have "$have" >/dev/null 2>&1 || how=build
  [ "$how" = build ] && rm -f "$W/.git/objects/info/alternates"
fi
# The fetch as the background job itself (exec), so stopping it at its time stops git, not a shell around it. The header
# goes in git's environment by export (a builtin: never an argument), in this subshell alone.
(
  cd "$W" || exit 10
  if [ -n "$auth" ]; then export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$scope.extraheader" GIT_CONFIG_VALUE_0="$auth"; fi
  exec git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never -c "protocol.\${url%%:*}.allow=always" -c http.sslVerify=true -c http.proxy= -c core.alternateRefsCommand=true -c core.commitGraph=false -c core.multiPackIndex=false -c maintenance.auto=false -c gc.auto=0 -c fetch.unpackLimit=1 -c transfer.unpackLimit=1 fetch -q --no-tags --no-recurse-submodules origin HEAD
) </dev/null >/dev/null 2>&1 &
pid=$!
auth=
( sleep "$bound"; : > "$T/fired"; kill -TERM "$pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
dog=$!
rc=0; wait "$pid" || rc=$?
kill "$dog" 2>/dev/null
if [ "$rc" -ne 0 ]; then
  if [ -e "$T/fired" ]; then [ "$how" = build ] && put "$bound $(date +%s)" ${WARM_SLOW}; say slow; fi
  say failed
fi
tip=$(g --git-dir="$W/.git" rev-parse --verify -q 'FETCH_HEAD^{commit}') || say failed
o=objects
if [ "$how" = build ]; then rm -rf .new .old && o=.new; fi
mkdir -p "$o/pack" || say failed
for f in "$W"/.git/objects/pack/*.pack "$W"/.git/objects/pack/*.idx; do
  [ -f "$f" ] || continue
  n=\${f##*/}
  [ -e "$o/pack/$n" ] || { t=$(mktemp "$o/pack/.$n.XXXXXX") && cp "$f" "$t" && chmod 644 "$t" && mv -f -T "$t" "$o/pack/$n"; } || { rm -f "$t"; say failed; }
done
if [ "$how" = build ]; then { [ ! -e objects ] || mv objects .old; } && mv .new objects || say failed; rm -rf .old ${WARM_SLOW}; fi
put "$tip" ${WARM_TIP} || say failed
[ "$how" = build ] && say built
say refreshed
`;

/** The exec's script for a repository's checkout: $1 the remote's URL (no credential), $2 the folder, $3 the URL prefix
 *  the header is for, $4 this claim's checkout id, $5 the warm copy's folder (or empty: none), $6 the run's own branch
 *  (or empty: detached), $7 the seconds the borrowing fetch may take. Its stdin's first line is an Authorization header, or empty. Its exit codes name the step that
 *  failed (10 the folder, 11 the fetch, 12 the checkout, 13 the borrow: run it again with no copy); on success it prints the commit, how many files there are, the
 *  default branch's name (- when the remote did not say), whether the checkout borrowed the warm copy (borrowed or
 *  none) and how many objects came from GitHub.
 *
 *  The run's checkout comes first, one commit deep, as with no copy at all, so a copy never costs a run its checkout:
 *   1. Where the copy can be borrowed, $P borrows it through a private folder of links to its packs and their indexes
 *      alone ($B; objects/info, loose objects, a commit-graph or a multi-pack index there are never read, and a copy
 *      holding objects/info or a loose object's folder is not borrowed), with core.alternateRefsCommand=true (no ref of
 *      it read, nothing run there), and its tip a ref of $P's: the one-deep fetch from GitHub then brings only what is
 *      new. That fetch and the check of step 2 have $7 seconds at most together (a share of the checkout's time,
 *      BORROW_SHARE); past it, as on any failure of either, the script ends (13) with nothing placed, and the server runs
 *      the checkout again with no copy, in an exec of its own given the checkout's whole time, so a copy never costs the
 *      run the time a checkout with no copy needs. The copy and every folder above it up to repos/ must be real folders,
 *      never links.
 *   2. What is checked out is the commit GitHub just sent (FETCH_HEAD), never one the copy names, and the run's
 *      repository is a second private one ($Q) that fetches that commit, one deep, from $P through git's own transport
 *      (file://): index-pack hashes every object it takes, and $Q parses the commit and its tree from those bytes, so an
 *      object of the copy whose bytes are not its name gives another name, and the fetch fails. Then nothing is borrowed:
 *      the script ends (13), and the checkout runs again with no copy (borrowed falls to none).
 *   3. With no copy to borrow, $P fetches one deep from GitHub and is the run's repository, as before.
 *  The copy itself is built or refreshed afterwards, by an exec of its own (COPY_SCRIPT), once the run's checkout is in
 *  its folder. The token is in $P's fetches alone here, in a private folder of the exec's, never in the copy or the run's
 *  .git; no git ever runs in the copy. */
const REPO_SCRIPT = `set -u
url=$1 dir=$2 scope=$3 claim=$4 warm=\${5:-} mine=\${6:-} cap=\${7:-1}
IFS= read -r auth || true
${GIT_PRELUDE}
${READ_NOWAIT}
branch=$(net ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" { sub("^refs/heads/", "", $2); print $2; exit }')
up() { net -c core.alternateRefsCommand=true -c core.commitGraph=false -c core.multiPackIndex=false -c maintenance.auto=false -c gc.auto=0 -c fetch.unpackLimit=1 -c transfer.unpackLimit=1 fetch -q --no-tags --no-recurse-submodules --depth=1 origin HEAD; }
real() { for p in "$warm" "\${warm%/*}" "\${warm%/*/*}" "$warm/objects" "$warm/objects/pack"; do [ ! -L "$p" ] || return 1; done; }
B=$P/.borrow have=
borrowable() {
  [ -n "$warm" ] && real && [ -d "$warm/objects/pack" ] && [ ! -e "$warm/objects/info" ] || return 1
  for d in "$warm"/objects/??; do [ -e "$d" ] && return 1; done
  have=$(rd "$warm/${WARM_TIP}")
  printf '%s' "$have" | grep -Eqx '[0-9a-f]{40}([0-9a-f]{24})?' || return 1
  rm -rf "$B" && mkdir -p "$B/pack" || return 1
  n=0
  for f in "$warm"/objects/pack/*.pack; do
    i=\${f%.pack}.idx
    [ -f "$f" ] && [ ! -L "$f" ] && [ -f "$i" ] && [ ! -L "$i" ] || continue
    ln -s "$f" "$B/pack/\${f##*/}" && ln -s "$i" "$B/pack/\${i##*/}" || return 1
    n=$((n + 1))
  done
  [ "$n" -gt 0 ] && [ "$n" -le ${WARM_PACKS} ]
}
unborrow() { rm -f .git/objects/info/alternates; g update-ref -d refs/warm/have >/dev/null 2>&1; }
# The borrow's own steps, the fetch from GitHub and the check of what it brought, under one watchdog: $cap seconds from
# the borrow's start for both. Each step's git is the background job itself (exec), its pid in $P/.borrowing, so the
# watchdog stops git, not a shell around it; a step that starts after the watchdog fired is stopped at once.
borrowing() {
  printf '%s\\n' "$1" > "$P/.borrowing"
  [ ! -e "$P/.borrow-over" ] || kill -TERM "$1" 2>/dev/null
  brc=0; wait "$1" || brc=$?
  return "$brc"
}
# The borrowing fetch: the header in git's environment alone (export, a builtin: never an argument).
upb() {
  (
    if [ -n "\${auth:-}" ]; then export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$scope.extraheader" GIT_CONFIG_VALUE_0="$auth"; fi
    exec git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never -c "protocol.\${url%%:*}.allow=always" -c http.sslVerify=true -c http.proxy= -c core.alternateRefsCommand=true -c core.commitGraph=false -c core.multiPackIndex=false -c maintenance.auto=false -c gc.auto=0 -c fetch.unpackLimit=1 -c transfer.unpackLimit=1 fetch -q --no-tags --no-recurse-submodules --depth=1 origin HEAD
  ) </dev/null >/dev/null 2>&1 &
  borrowing "$!"
}
Q=$P/.agentrun-run
verified() {
  tip=$(g rev-parse --verify -q 'FETCH_HEAD^{commit}') && g update-ref refs/repo/head "$tip" || return 1
  rm -rf "$Q" && g init -q --template= "$Q" >/dev/null 2>&1 && g --git-dir="$Q/.git" remote add origin "$url" || return 1
  (
    exec git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never --git-dir="$Q/.git" -c protocol.file.allow=always -c transfer.fsckObjects=true -c core.alternateRefsCommand=true fetch -q --no-tags --depth=1 "file://$P" refs/repo/head:refs/repo/head
  ) </dev/null >/dev/null 2>&1 &
  borrowing "$!"
}
mode=none
if borrowable && printf '%s\\n' "$B" > .git/objects/info/alternates && g -c core.alternateRefsCommand=true update-ref refs/warm/have "$have" >/dev/null 2>&1; then mode=borrowed; else unborrow; fi
R=$P
if [ "$mode" = borrowed ]; then
  ( trap 'kill "$s" 2>/dev/null; exit 0' TERM; sleep "$cap" & s=$!; wait "$s"; : > "$P/.borrow-over"; kill -TERM "$(cat "$P/.borrowing" 2>/dev/null)" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
  bd=$!
  ok=0; upb && verified || ok=1
  kill -TERM "$bd" 2>/dev/null; wait "$bd" 2>/dev/null
  [ "$ok" -eq 0 ] && R=$Q || exit 13
fi
if [ "$mode" = none ]; then
  up || exit 11
  tip=$(g rev-parse --verify -q 'FETCH_HEAD^{commit}') || exit 12
  g update-ref refs/repo/head "$tip" || exit 12
fi
fetched=$(g count-objects -v | awk '$1 == "in-pack:" { print $2 }')
rg() { g --git-dir="$R/.git" "$@"; }
place || exit 10
if [ -n "$mine" ] && g check-ref-format "refs/heads/$mine"; then
  rg --work-tree=. checkout -q -B "$mine" refs/repo/head || exit 12
else
  rg --work-tree=. -c advice.detachedHead=false checkout -q --detach refs/repo/head || exit 12
fi
rg ls-tree -r --name-only HEAD > "$R/.git/${FILE_LIST}" || exit 12
commit=$(rg rev-parse HEAD) || exit 12
files=$(wc -l < "$R/.git/${FILE_LIST}" | tr -d ' ')
mv "$R/.git"/* .git/ || exit 10
printf '%s\\n' "$claim" > .git/${LAID_FILE} || exit 10
printf '%s %s %s %s %s\\n' "$commit" "$files" "\${branch:--}" "$mode" "\${fetched:-0}"
`;

/** A warm copy of a repository (REPO_SCRIPT): a folder of git objects on the run's own disk that a checkout borrows from
 *  and refreshes, so a second run on the same repository fetches only what is new. On Archil alone (warmCopyOf): `key`,
 *  a folder of the run's disk the exec mounts (the agent's own disk, or its workspace's when
 *  the run is on it), in no run's folder, so no computer mounts it. `path`, a folder of this machine's, is no server's:
 *  a test's, which runs the same scripts on this machine. */
export type WarmCopy = { readonly path: string } | { readonly key: string };

/** Where repository `repo`'s warm copy is for a checkout on `workspace`: a folder of its Archil disk. None where the run's
 *  folder is this machine's (Mode 1): there the checkout is as it always was, one commit deep with no copy. None for a
 *  name the server never builds a path from. Older copies may include objects fetched with the server's App. Only a
 *  checkout with a token for this repository may mount one. Anonymous fetches have their own copy from the first
 *  fetch on, including when a mint was refused. No repository name can contain "@". */
export function warmCopyOf(workspace: Workspace, repo: string, access: "app" | "anonymous"): WarmCopy | undefined {
  if (localFolderOf(workspace) !== undefined) return undefined;
  const [owner = "", name = "", extra] = repo.split("/");
  if (extra !== undefined || !REPO_OWNER.test(owner) || !REPO_NAME_PART.test(name) || name === "." || name === "..") return undefined;
  return { key: `repos/${owner}/${name}.warm${access === "app" ? "" : "@public"}` };
}

/** What a repository's checkout reads of the run, beside a pull request's options: `repo`, the launch's (the start body's,
 *  checked against the agent's binding), else the first https://github.com/<owner>/<repo> the run's first message names
 *  (github.ts githubTargetOf: its owner's words, or a github trigger's payload tag). */
export type RepoCheckoutOptions = PrCheckoutOptions & {
  readonly repo?: string;
  /** For tests: the move-aside folder's name (moveAside). */
  readonly asideName?: () => string;
  /** Where the repository's warm copy is (warmCopyOf), for the repository the run names; none: a one-deep fetch alone. */
  readonly warm?: (repo: string, access: "app" | "anonymous") => WarmCopy | undefined;
  /** The run's own branch the checkout is made on (agentrun/<run>); none: detached, as before. */
  readonly branch?: string;
  /** The run holds a credential to push its branch with and is not held to read-only commands: only then is it told it
   *  can push its branch to share its work. */
  readonly push?: boolean;
};

/** What a repository's checkout says of its fetch, beside its note: how it used the warm copy, and how many objects came
 *  from the remote (the count a second run on the same repository keeps small). */
export type RepoCheckout = PrCheckout & {
  /** Whether the run's checkout borrowed the warm copy (and it held), or fetched one deep with none. */
  readonly warm?: "borrowed" | "none";
  /** What became of the warm copy once the run's checkout landed: built, refreshed, busy (another run's checkout or
   *  copy step held its lock, or on Archil its folder), slow (out of its time), skipped (a build that ran out of time
   *  recently), failed, refused (a link on its path) or no-time. */
  readonly copy?: string;
  readonly fetched?: number;
};

/** The repository the run names, checked out in the run's folder at the head of its default branch, one commit deep: the
 *  server's own fetch, with the App's token for that one repository and `contents: read` alone (or none: anonymous, which
 *  a public repository answers), revoked once the fetch is done, never kept. Never throws for a checkout that could not be
 *  made: the run is told why. */
export async function repoCheckout(options: RepoCheckoutOptions): Promise<RepoCheckout> {
  const { workspace } = options;
  const named = options.repo !== undefined ? { repo: options.repo } : githubTargetOf(isObject(options.input) ? options.input.content : options.input, { payload: options.fromGitHub === true });
  const [owner, name, extra] = (named?.repo ?? "").split("/");
  if (!named || !owner || !name || extra !== undefined || !REPO_OWNER.test(owner) || !REPO_NAME_PART.test(name) || name === "." || name === "..") return noCheckout("No checkout was made: this run names no GitHub repository (https://github.com/<owner>/<repo> in its first message), so there is no repo/ folder.");
  const repo = `${owner}/${name}`;
  const web = (options.web ?? GITHUB_WEB).replace(/\/+$/, "");
  // A repository's checkout is the run's work, not the claim's: one an earlier claim of this run made is in the run's own
  // folder (its agent's, in its workspace) as that claim left it, edits and local commits with it, and is kept: nothing
  // is fetched over it, and no token is minted.
  const earlier = await kept(workspace);
  if (earlier === undefined) return noCheckout(`No checkout was made: the run's folder could not be read to find the one an earlier claim of this run left in ${CHECKOUT_DIR}/, so nothing was fetched over it. Try again later.`);
  // A repo/ that is not a whole checkout of ours (unfinished, its .git changed or gone, the agent's own) is never fetched
  // into nor deleted: it is moved aside first, whole, and the run is told where.
  const aside = earlier ? {} : await moveAside(workspace, options.asideName);
  if (aside.refused !== undefined) return noCheckout(aside.refused);
  if (earlier) return { note: `The repository ${repo} is in ${CHECKOUT_DIR}/ as an earlier claim of this run checked it out and left it, with its edits and local commits: the server fetched nothing over it, and put no credential in it.`, end: async () => {} };

  let token: string | undefined;
  let anonymous = "";
  if (options.mint) {
    try {
      const got = await options.mint({ repo, ...("installation" in named && named.installation !== undefined ? { installation: named.installation } : {}) }, { contents: "read" });
      if (got.ok) token = got.token;
      else anonymous = got.reason === "not_installed" ? `the GitHub App is not installed on ${repo}` : got.message;
    } catch (error) {
      anonymous = `GitHub did not make a token (${(error as Error)?.message ?? error})`;
    }
  } else anonymous = "this server has no GitHub App";
  const header = token ? `Authorization: Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}` : "";
  const secrets = token ? [token, header, header.slice("Authorization: Basic ".length)] : [];
  if (secrets.length) options.hold?.(secrets);

  const claim = randomUUID();
  const where = checkoutPlace(workspace, claim, secrets);
  const removal = where.removal;
  // Where an earlier repo/ was moved aside to, said whatever the fetch then does.
  const moved = aside.moved === undefined ? "" : ` What was in ${CHECKOUT_DIR}/ before (an unfinished checkout, or one whose .git changed) is in ${aside.moved}/, as it was left.`;
  // Revoked once, on every way out (a stop, an exec that throws, a failure, the copy step's end), before anything else
  // there, as prCheckout's: a runner killed mid-fetch leaves it to expire within its hour. On a stop, at once: an Archil
  // exec cannot be stopped, and a copy step it leaves running fetches no more with it.
  let revoked = false;
  const revoke = async (): Promise<void> => {
    if (revoked) return;
    revoked = true;
    if (token && options.revoke) await options.revoke(token).catch(() => {});
  };
  options.held?.({ end: removal });
  // The fetch and the copy into the run's folder share the checkout's time.
  const budget = options.timeoutMs ?? CHECKOUT_MS;
  let deadline = Date.now() + budget;
  const warm = options.warm?.(repo, token ? "app" : "anonymous");
  let sha = "", count = "", branch = "", used = "", fetched = "", copy: string | undefined;
  /** Whether .git's `file` names this claim; undefined when it could not be read. */
  const names = async (file: string): Promise<boolean | undefined> => workspace.read(`${CHECKOUT_DIR}/.git/${file}`).then(
    (bytes) => Buffer.from(bytes).toString("utf8").trim() === claim,
    (error: unknown) => isWorkspaceError(error) && error.code !== "UNAVAILABLE" && error.code !== "TIMEOUT" ? false : undefined,
  );
  // A checkout the server could not confirm: never removed nor fetched over, by this claim or its end. The next claim
  // keeps it if it finds the marker, else moves it aside whole (moveAside).
  const unconfirmed = (): RepoCheckout => {
    options.held?.({ end: async () => {} });
    const last = options.push === true ? "push what must last" : `keep a copy of what must last outside ${CHECKOUT_DIR}/`;
    return noCheckout(`The checkout of ${repo} in ${CHECKOUT_DIR}/ could not be confirmed as saved, so it was left as it is and may be incomplete. If you work in it, ${last}: when this run starts again, the server may move it aside whole, to a ${CHECKOUT_DIR}.kept-* folder it names, and check the repository out afresh.${moved}`);
  };
  // A command that gave no answer may have ended or still run: what it laid, told by the owner file it writes first, is
  // left alone, as it is when that file could not be read. False: it laid nothing.
  const mayHaveLaid = async (): Promise<boolean> => (await names(OWNER_FILE)) !== false;
  /** The laid checkout marked whole: false when that could not be confirmed. From here it is the run's, so a lost claim
   *  leaves it (the next claim keeps it): its removal is no longer the claim's. */
  const confirmed = async (): Promise<boolean> => {
    options.held?.({ end: async () => {} });
    try {
      await where.confirm();
      return true;
    } catch {
      options.signal?.throwIfAborted();
      return false;
    }
  };
  // A command that answered, but not well: a checkout it had laid whole all the same is kept.
  const cut = async (why: string): Promise<PrCheckout> => {
    const laid = await names(LAID_FILE);
    if (laid === false) return failed(why);
    if (laid === undefined || !(await confirmed())) return unconfirmed();
    return { note: `The repository ${repo} was checked out in ${CHECKOUT_DIR}/, but its checkout output could not be read.${moved}`, end: async () => {} };
  };
  const failed = async (why: string): Promise<PrCheckout> => {
    await revoke();
    await removal().catch(() => {});
    return noCheckout(`The repository ${repo} could not be checked out (${why}), so there is no ${CHECKOUT_DIR}/ folder: read it through the GitHub tools if you have them, else say that you could not read it.${moved}`);
  };
  try {
    // Every checkout exec has the checkout's whole time. A borrowing one spends BORROW_SHARE of it at most on the
    // borrow's own steps (REPO_SCRIPT's watchdog, $7): past it, or when the copy fails its check, it ends with 13 and
    // runs again with no copy, given the whole time again. The steps after the borrow are a plain checkout's own, so a
    // borrowing exec that runs out of time is not run again: a plain one would spend that time again. A checkout whose
    // time is too short for a borrow of a second borrows nothing. Mount queueing is separate: it waits at most
    // BORROW_WAIT_MS and only the actual wait is spent.
    const cap = borrowCap(budget);
    const offered = cap >= 1 ? warm : undefined;
    const run = (lend: WarmCopy | undefined) => where.run(
      ["sh", "-c", REPO_SCRIPT, "sh", `${web}/${repo}.git`, CHECKOUT_DIR, `${web}/`, claim, lend === undefined ? "" : "path" in lend ? lend.path : `/mnt/archil/${WARM_MOUNT}`, options.branch ?? "", String(Math.max(1, cap))],
      { env: checkoutEnv(), stdin: Buffer.from(`${header}\n`, "utf8"), secretStdin: true, timeoutMs: budget, ...(lend !== undefined && "key" in lend ? { mounts: { [WARM_MOUNT]: lend.key }, mountsQueueMs: BORROW_WAIT_MS } : {}), ...(options.signal ? { signal: options.signal } : {}) },
    );
    const mounted = offered !== undefined && "key" in offered;
    let lent = offered;
    let result;
    try {
      result = await run(offered);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (await mayHaveLaid()) return unconfirmed();
      if (!mounted) return failed(`the fetch could not run: ${tail(String((error as Error)?.message ?? error), secrets)}`);
      lent = undefined;
      deadline = Date.now() + budget;
      try {
        result = await run(undefined);
      } catch (again) {
        if (options.signal?.aborted) throw again;
        if (await mayHaveLaid()) return unconfirmed();
        return failed(`the fetch could not run: ${tail(String((again as Error)?.message ?? again), secrets)}`);
      }
    }
    if (lent !== undefined && !result.timedOut && result.code === 13) {
      deadline = Date.now() + budget;
      try {
        result = await run(undefined);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (await mayHaveLaid()) return unconfirmed();
        return failed(`the fetch could not run: ${tail(String((error as Error)?.message ?? error), secrets)}`);
      }
    }
    if (result.timedOut) return cut(`the fetch took more than ${Math.round(budget / 1000)} s`);
    if (result.code !== 0) {
      const step = result.code === 10 ? "its folder could not be made" : result.code === 11 ? `${web}/${repo} did not give its default branch${token ? "" : `, fetched with no token: ${anonymous}`}` : result.code === 12 ? "its head could not be checked out" : `git ended with ${result.code ?? result.signal}`;
      const said = tail(result.stderr, secrets);
      return cut(said ? `${step}: ${said}` : step);
    }
    const placed = await placedOr(where, options.signal, deadline, secrets);
    if (placed !== undefined) return (await names(COMPLETE_FILE)) === false ? failed(placed) : unconfirmed();
    [sha = "", count = "", branch = "", used = "", fetched = ""] = Buffer.from(result.stdout).toString("utf8").trim().split(/\s+/);
    // Before the copy step, which a lost claim cuts short.
    if (!(await confirmed())) return unconfirmed();
    // Only now, with what is left of the checkout's time, the copy (copyStep). A copy the checkout could not have is held
    // by another run's checkout or copy step: busy.
    copy = warm === undefined ? undefined : offered === undefined ? "no-time" : lent === undefined ? "busy" : await copyStep(workspace, warm, { url: `${web}/${repo}.git`, scope: `${web}/`, header, claim, how: used === "borrowed" ? "refresh" : "build", deadline, ...(options.signal ? { signal: options.signal } : {}) });
  } finally {
    await revoke();
  }
  const at = /^[0-9a-f]{40}$/.test(sha) ? sha : "its head";
  const named_ = branch !== "-" && /^[A-Za-z0-9._\/-]{1,255}$/.test(branch) ? ` ${branch}` : "";
  const files = /^\d{1,9}$/.test(count) ? `Its ${count} ${count === "1" ? "file is" : "files are"} listed in ${CHECKOUT_DIR}/.git/${FILE_LIST}, one path a line. ` : "";
  const own = options.branch !== undefined ? `, on the run's own branch ${options.branch},` : ",";
  // Only a run that holds a push credential and is not held to read-only commands is told it can push its branch.
  const share = options.branch !== undefined && options.push === true ? ` Its origin is ${web}/${repo}: push your branch there to share your work, and fetch another run's branch (agentrun/<run>) from there.` : "";
  // Kept at the claim's end (no removal): the run's next claim finds it as this one leaves it (kept above).
  return {
    note: `The repository ${repo} is checked out in ${CHECKOUT_DIR}/ at the head of its default branch${named_}, commit ${at} (ref repo/head)${own} by the server before this run began. ${files}It is a shallow clone (that one commit, no history), and the server put no credential in it. It stays in the run's folder from one claim of the run to the next, with your edits.${share}${moved}`,
    end: async () => {},
    ...(used === "borrowed" || used === "none" ? { warm: used } : {}),
    ...(copy !== undefined ? { copy } : {}),
    ...(/^\d{1,12}$/.test(fetched) ? { fetched: Number(fetched) } : {}),
  };
}

/** The warm copy built or refreshed (COPY_SCRIPT), an exec of its own once the run's checkout is in its folder: on this
 *  machine in a private folder of its own (Mode 1), else the run's Workspace's exec with the copy mounted (Archil). Its
 *  time is half of what is left of the checkout's, at most WARM_MAX_S, with 2 s kept for the exec's own end. What became
 *  of the copy, in COPY_SCRIPT's word; never throws (a stop's abort aside): the run's checkout stands whatever it says. */
async function copyStep(workspace: Workspace, warm: WarmCopy, at: { url: string; scope: string; header: string; claim: string; how: "build" | "refresh"; deadline: number; signal?: AbortSignal }): Promise<string> {
  const left = Math.floor((at.deadline - Date.now()) / 1000);
  const bound = Math.min(WARM_MAX_S, Math.floor((left - 2) / 2));
  if (bound < 1) return "no-time";
  const local = "path" in warm;
  const argv = ["sh", "-c", COPY_SCRIPT, "sh", at.url, at.scope, local ? warm.path : `/mnt/archil/${WARM_MOUNT}`, at.how, String(bound), local ? posix.normalize(warm.path).split("/").slice(-3).join("/") : "", at.claim];
  // On Archil the copy's folder waits COPY_WAIT_MS at most for another run's hold on it (busy), inside half the time left.
  const options: ExecOptions = { env: checkoutEnv(), stdin: Buffer.from(`${at.header}\n`, "utf8"), secretStdin: true, timeoutMs: (bound + 2) * 1000, ...(local ? {} : { mounts: { [WARM_MOUNT]: warm.key }, mountsQueueMs: COPY_WAIT_MS }), ...(at.signal ? { signal: at.signal } : {}) };
  let folder: string | undefined;
  try {
    folder = local ? await mkdtemp(join(tmpdir(), "agentrun-warm-")) : undefined;
    const ran = await (folder !== undefined ? localWorkspace(folder) : workspace).exec(argv, options);
    if (ran.timedOut) return "slow";
    return /^copy ([a-z-]{1,16})$/.exec(Buffer.from(ran.stdout).toString("utf8").trim())?.[1] ?? "failed";
  } catch (error) {
    if (at.signal?.aborted) throw error;
    // On Archil, an exec that could not have the copy's folder: another run's checkout or copy step held it.
    return local ? "failed" : "busy";
  } finally {
    if (folder !== undefined) await rm(folder, { recursive: true, force: true }).catch(() => {});
    // The script's own folder, which its trap removes unless a stop killed it first (this machine's exec alone).
    if (local) await rm(`${WARM_TMP}${at.claim}`, { recursive: true, force: true }).catch(() => {});
  }
}

/** Whether the run's folder holds a whole checkout a claim of the server's made (its .git's COMPLETE_FILE, written last),
 *  read through the folder's Workspace; undefined when the folder could not be read (unavailable, timed out): nothing is
 *  fetched over it. */
async function kept(workspace: Workspace): Promise<boolean | undefined> {
  return workspace.read(`${CHECKOUT_DIR}/.git/${COMPLETE_FILE}`).then(() => true, (error: unknown) => (isWorkspaceError(error) && error.code !== "UNAVAILABLE" && error.code !== "TIMEOUT" ? false : undefined));
}

/** The exec's move-aside, where the run's folder is not this machine's: $1 repo/, $2 the new folder. The folder is made
 *  first (mkdir fails on anything there, a link included, never following it), then repo/ renamed onto it, on the same
 *  filesystem alone: mv's copy across filesystems is never reached. No program runs inside either tree. */
const ASIDE_SCRIPT = `set -u
[ -L "$1" ] && exit 20
mkdir -- "$2" || exit 21
[ "$(stat -c %d -- "$1")" = "$(stat -c %d -- .)" ] && [ "$(stat -c %d -- "$2")" = "$(stat -c %d -- .)" ] || { rmdir -- "$2" 2>/dev/null; exit 22; }
mv -T -- "$1" "$2" || { rmdir -- "$2" 2>/dev/null; exit 23; }
[ -e "$1" ] && exit 24
exit 0`;

/** A repo/ that is no whole checkout of ours moved aside, whole, to a folder of its own beside it in the run's folder
 *  (repo.kept-<UTC time>-<random>), so nothing of it is fetched into or lost; `moved` names it. Nothing there, an empty
 *  folder or a link: left to the checkout as before (a link is refused there, never followed). Fails closed, in
 *  `refused`, with nothing fetched: the new folder's name already taken in any form, KEPT_ASIDE_MAX such folders there
 *  already, a rename that can't be one (another filesystem, a folder that can't be written). Never copies, never deletes,
 *  never runs anything inside either tree. */
async function moveAside(workspace: Workspace, named?: () => string): Promise<{ moved?: string; refused?: string }> {
  // A folder that can't be read or listed: left as it is, and the run told why it has no checkout.
  return movedAside(workspace, named).catch((error: unknown) => ({ refused: `No checkout was made: the run's ${CHECKOUT_DIR}/ could not be read to move it aside (${(error as Error)?.message ?? error}), so it was left as it is and nothing was fetched.` }));
}

async function movedAside(workspace: Workspace, named?: () => string): Promise<{ moved?: string; refused?: string }> {
  const at = await workspace.stat(CHECKOUT_DIR);
  if (at === undefined || at.kind === "link") return {};
  if (at.kind === "dir" && (await workspace.list(CHECKOUT_DIR)).length === 0) return {};
  const refused = (why: string) => ({ refused: `No checkout was made: the run's ${CHECKOUT_DIR}/ is not a whole checkout of the server's (unfinished, or its .git changed), and ${why}, so it was left as it is and nothing was fetched.` });
  const asides = (await workspace.list("")).filter((entry) => entry.name.startsWith(`${CHECKOUT_DIR}.kept-`));
  if (asides.length >= KEPT_ASIDE_MAX) return refused(`the run's folder already holds ${asides.length} earlier ${CHECKOUT_DIR}/ folders moved aside (${CHECKOUT_DIR}.kept-*): remove those you don't need`);
  const target = named?.() ?? `${CHECKOUT_DIR}.kept-${new Date().toISOString().replace(/[-:.]/g, "")}-${randomBytes(6).toString("hex")}`;
  if ((await workspace.stat(target)) !== undefined) return refused(`${target} is already there`);
  const folder = localFolderOf(workspace);
  try {
    if (folder !== undefined) {
      // Made first, alone: mkdir fails on anything at the name (a link included, never followed). rename then replaces
      // only that empty folder; another filesystem (EXDEV), a name filled meanwhile, or no right to write: it throws.
      await mkdir(join(folder, target));
      // A rename that fails takes back the folder this attempt made, if it is still empty (rmdir: never recursive, never
      // through a link); anything else at it is left.
      await rename(join(folder, CHECKOUT_DIR), join(folder, target)).catch(async (error: unknown) => {
        await rmdir(join(folder, target)).catch(() => {});
        throw error;
      });
    } else {
      const result = await workspace.exec(["sh", "-c", ASIDE_SCRIPT, "sh", CHECKOUT_DIR, target], { env: checkoutEnv(), timeoutMs: CHECKOUT_MS });
      if (result.code !== 0) throw new Error(`exit ${result.code ?? result.signal}`);
    }
  } catch (error) {
    return refused(`it could not be moved aside to ${target} (${(error as Error)?.message ?? error})`);
  }
  // Moved: whatever the folder says now, the run is told where repo/ went.
  const after = await workspace.stat(CHECKOUT_DIR).then((at) => (at === undefined ? "gone" : "there"), (error: unknown) => `unread: ${(error as Error)?.message ?? error}`);
  if (after !== "gone") return { refused: `No checkout was made: the run's ${CHECKOUT_DIR}/ was not a whole checkout of the server's, and was moved aside to ${target}/, as it was; but the run's folder ${after === "there" ? `had a ${CHECKOUT_DIR}/ again after the move` : `could not be read after the move (${after.slice("unread: ".length)})`}, so nothing was fetched.` };
  return { moved: target };
}

const REPO_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO_NAME_PART = /^[A-Za-z0-9._-]{1,100}$/;
