// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the agent is the project. A pane mounts its agent's workspace
// (workspace/paths.ts agentWorkspaceKey), the one folder every pane of the agent works in, and the agent's repository
// lives at its root. This module is the server's half of that repository: its clone, made once, and every push out of
// it. The agent holds no GitHub token of the server's: both are the server's own git, reached through pr-checkout.ts's
// machinery (GIT_CALLS, checkoutEnv, the header on stdin, the redactor's tail). The one exception is a run whose operator
// opted in (RunCreate `github: "operator"`, operator-github.ts): its own shell commands are handed the token its operator
// mints for it, in each command's environment alone, never the App's.
//
// The clone (cloneAgentRepo), at a pane's claim, only when the workspace has no .git: a .git already there (the agent's
// own, an earlier pane's clone) means nothing is done. Nor does it ever write over the workspace's own work: a path the
// repository has that the workspace holds already, other than a folder both have or a file of the same bytes, means
// nothing is copied, and the pane's first thread is told which path to move aside. The repository is the run's (its launch's `repo`: the start's,
// else the agent's one bound repository, run-repo.ts). The App's installation token for that one repository,
// contents read alone, goes in on stdin and is revoked once the clone is done. The clone is partial (--filter=blob:none:
// the default branch's full history, each file's contents fetched when git first needs it), in a private repository in
// the exec machine's own /tmp, its tip's files fetched there with the header; then the header is gone, the files are
// written whole into a folder of the clone's own in the workspace, each is given its name by a step that never replaces
// what has that name (CLONE_SCRIPT's lay), the repository's .git waits beside them under another name, and once that command has answered a
// second one renames it to .git (LAND_SCRIPT). The default branch is a real
// local branch tracking origin, origin's URL is GitHub's plain https URL with no credential, and nothing removes the
// clone at the claim's end. Where it runs:
//   - Mode 2 (an Archil disk with serverless exec): one exec on the workspace, Archil's.
//   - Mode 2 where the region runs no command (archil-settings.ts noExecRegionOf): one exec in a computer this claim
//     started, the workspace mounted in it (the pane's loop makes one for it, as pr-checkout.ts checkoutWhereNoExec does).
//   - Mode 1 (the workspace on this machine): the script runs whole in a private folder of this machine's, and the
//     clone is copied into the workspace through its Workspace, which follows no link (checkoutPlace's way), each file
//     made only where nothing is. .git/config goes first, which one of two starts alone can make, and .git/HEAD
//     last, so a copy cut short leaves a .git git does not take for a repository, which the next pane is told of.
// A clone that fails never stops the pane: its session starts, and its first thread is told why.
//
// EXPERIMENTAL, on a workspace disk with a mirror of the repository (repo-mirror.ts): the clone borrows from the mirror
// instead (git's alternates at /ws/<mirror>/objects, which every pane reads), with no token, and a push's private copy
// borrows from the server's own mount of the same mirror (borrowedMirror), never from a path the agent wrote.
//
// The push (pushBranch), when the agent asks (pane-mcp.ts push_branch): the workspace's HEAD pushed to
// refs/heads/<branch> (the current branch's own name unless one is given), never to the repository's default branch.
// git never runs with a token in the agent's .git: the objects, refs, packed-refs and HEAD are copied into a bare
// repository of the server's in a private folder, with a config of the server's own (origin the run's repository's
// plain URL, never the agent's remote), no hook, alternates or link kept; then that copy pushes, not forced, with the
// App's token for that one repository, contents write alone, on stdin, revoked once the push is done. In Mode 2 the copy
// and the push are one exec on the disk (Archil's). In Mode 1, and where the region runs no command, the copy is read
// through the Workspace (no link followed) into a private folder of this machine's, and git runs there.
//
// The pull request (openPullRequest), EXPERIMENTAL: GitHub's REST API (github-pull-request.ts openPull) with the App's
// token for the repository, pull requests write alone, for a branch a push of this claim made.
import { randomUUID } from "node:crypto";
import { ARCHIL_TOOL_UID, WORKSPACE_VIEW } from "@parcha/agentrun-computer";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GITHUB_API, GITHUB_WEB } from "../github.js";
import { openPull } from "../github-pull-request.js";
import { REPO_NAME } from "../run-repo.js";
import { localFolderOf, localMaker, localWorkspace } from "../workspace/local.js";
import { isWorkspaceError, type ExecResult, type Workspace } from "../workspace/workspace.js";
import type { GithubAppMint } from "./mcp-github.js";
import { CHECKOUT_MS, checkoutEnv, GIT_CALLS, tail } from "./pr-checkout.js";

/** Where a clone's or a push's exec mounts the workspace's mirror: /mnt/archil/<MIRROR_MOUNT>. */
const MIRROR_MOUNT = "mirror";

/** The mirror (a key from the disk's root) the workspace's repository borrows from, read from its
 *  .git/objects/info/alternates: only a line that is exactly /ws/<one of repo-mirror.ts's keys for `repo`>/objects. The
 *  agent writes that file, so any other line names nothing, and a push's copy never borrows from a path the agent chose. */
export async function borrowedMirror(workspace: Workspace, repo: string): Promise<string | undefined> {
  const text = await workspace.read(".git/objects/info/alternates").then((bytes) => Buffer.from(bytes).toString("utf8"), () => "");
  const own = `repos/${repo}.git`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const line = new RegExp(`^${WORKSPACE_VIEW}/(${own}(?:@[1-9][0-9]{0,5})?)/objects$`);
  for (const at of text.split("\n")) {
    const found = line.exec(at.trim());
    if (found) return found[1];
  }
  return undefined;
}

/** The private repository a clone is made in, and a push pushes from, in its exec machine's own /tmp, by an id of the
 *  call's own. */
const CLONE_DIR = "/tmp/agentrun-clone-";
const PUSH_DIR = "/tmp/agentrun-push-";
/** Who a clone written as root belongs to: the tool user a computer's Archil mount runs every tool as. */
const CLONE_OWNER = `${ARCHIL_TOOL_UID}:${ARCHIL_TOOL_UID}`;

/** The App's token (also repo-mirror.ts's), its Authorization header (what goes on stdin), and every form of it the redactor holds. */
export async function tokenFor(mint: GithubAppMint | undefined, repo: string, permissions: Record<string, "read" | "write">): Promise<{ token?: string; header: string; secrets: string[]; why: string }> {
  if (!mint) return { header: "", secrets: [], why: "this server has no GitHub App" };
  let got: Awaited<ReturnType<GithubAppMint>>;
  try {
    got = await mint({ repo }, permissions);
  } catch (error) {
    return { header: "", secrets: [], why: `GitHub did not make a token (${(error as Error)?.message ?? error})` };
  }
  if (!got.ok) return { header: "", secrets: [], why: got.reason === "not_installed" ? `the GitHub App is not installed on ${repo}` : got.message };
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${got.token}`, "utf8").toString("base64")}`;
  return { token: got.token, header, secrets: [got.token, header, header.slice("Authorization: Basic ".length)], why: "" };
}

export interface AgentRepoOptions {
  /** The agent's workspace: its exec runs the script in Mode 2 (Archil's, or a computer's where the region runs none). */
  readonly workspace: Workspace;
  /** The run's repository (its launch's `repo`), owner/name. */
  readonly repo: string | undefined;
  /** The server's GitHub App mint, when it has one the runner can open: none, the clone is anonymous (a public
   *  repository's), and a push is refused. */
  readonly mint?: GithubAppMint;
  /** The token revoked at GitHub once it is used: best effort. */
  readonly revoke?: (token: string) => Promise<void>;
  /** Each secret handed to the run's redactor before it is used. */
  readonly hold?: (secrets: readonly string[]) => void;
  /** EXPERIMENTAL: the workspace's mirror of the repository (repo-mirror.ts), a key from its disk's root, where an
   *  Archil exec runs the clone: the clone borrows its objects (alternates at /ws/<key>/objects) and needs no token. */
  readonly mirror?: string;
  /** A line for the runner's log. */
  readonly say?: (line: string) => void;
  /** GitHub's site: a test's own. Absent, https://github.com. */
  readonly web?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Where a clone runs where the workspace's own Workspace runs no command (a region with no serverless exec): a computer
 *  this claim started, the workspace mounted in it, made when a clone is needed and let go once it is done. */
export type CloneExecIn = () => Promise<{ readonly workspace: Workspace; release(): Promise<void> }>;

/** What a pane's first thread is told of its workspace's repository, and whether the server cloned it now. */
export type AgentRepoNote = { readonly note: string; readonly cloned: boolean };

/** The line that says how work leaves the workspace: through the server's tools, never the agent's git push. */
export const PUSH_WORDS = "You hold no GitHub token, so `git push` from here fails: to publish work, commit it on a branch of its own (never the repository's default branch) and call the agentrun MCP tool push_branch, which pushes this workspace's HEAD for you, then open_pull_request to open a pull request for it.";

/** The folder in a clone's own folder that holds its files until each has its name in the workspace. */
const CLONE_FILES = "agentrun-files";

/** The clone's script, run in the workspace's root or a private folder: $1 the remote's URL (no credential), $2 the URL
 *  prefix the header is for, $3 the clone's id, $4 "copy" when the clone is then copied (Mode 1: links become files,
 *  core.symlinks false), $5 the owner, uid:gid, an exec running as root writes the clone as, and where it borrows from
 *  the workspace's mirror (EXPERIMENTAL): $6 the mirror as the exec mounts it, $7 the mirror as the pane reads it
 *  (/ws/<key>). Then the branch is the mirror's HEAD, its commit read by the mirror's name (--git-dir) and taken once it is
 *  found among the objects borrowed through alternates (no git is started in the mirror, nothing fetched from GitHub, no
 *  token, no partial clone), and the .git copied into the workspace names $7/objects as its alternates. Its
 *  stdin's first line is an Authorization header, or empty. Exit 0 with "present" when a .git is there; else "cloned <branch> <sha>". Its exit
 *  codes name the step that failed: 10 the folder, 11 the fetch, 12 the checkout, 13 no default branch, 14 a path of the
 *  clone's the workspace holds already (printed "conflict <path>"), before anything is copied: a folder on both sides is
 *  looked into, and a regular file on both sides with the same bytes, or a link with the same target, is no conflict (a
 *  copy cut short, tried again); 15 such a path that came after that look (printed "came <path>"); 16 a disk that gives
 *  no file its name in the way below.
 *
 *  The private repository is made whole, files checked out, then copied with their owner, modes and times kept (cp -a)
 *  into a folder of the clone's own in the workspace (named by $3: its .git, the files in CLONE_FILES in that). From there
 *  each file takes its name by a hard link (ln, never -f; of a link, the link itself), which the kernel refuses where
 *  anything has the name, and each folder is made or entered. The folder is ln's last operand, with a slash: a Mac's ln
 *  has neither -t nor -T, and a folder that has a file's name is refused so too, never entered. Several names go in one command, so where it fails each is
 *  looked at by itself: "File exists" alone means that a name is taken. The root's files go
 *  first, so a disk that makes no link is found out there. Folders are made, and those in the clone's own folder removed,
 *  up to 64 in one command: what runs once for each folder is ln alone. So nothing in the workspace is written over, a start cut at any point leaves whole files
 *  alone, and one of two starts takes the other's files for its own. Nothing else is tried where a disk makes no link.
 *  .git is looked for before every few files, and nothing more is laid once it stands (another start's, whose LAND_SCRIPT
 *  may have removed this clone's folder too). What stays open: a file (or an empty folder) the agent removes between that look and the link is
 *  laid again, never one written over. A lock would close that, and a start that died would keep the lock. LAND_SCRIPT
 *  then renames the clone's folder to .git. With "copy" the folder is the server's own and empty, nobody else writes in it,
 *  and all of it is copied there as it is: copyInto keeps from writing over. Archil's exec runs as root, and a
 *  computer's mount gives the tool user every path that is not its own, one chown at a time over FUSE: a clone of
 *  thousands of files outlasted the mount's bound. So, run as root, the script gives the private repository to the tool
 *  user first, on the exec machine's own disk, and the copy writes nothing that walk would have to change. Run as anyone
 *  else (Mode 1 on this machine, a computer's exec as the tool user) it owns what it writes already. */
const CLONE_SCRIPT = `set -u
url=$1 scope=$2 claim=$3 copy=$4 owner=$5 mirror=\${6:-} borrow=\${7:-}
IFS= read -r auth || true
${GIT_CALLS}
here=$(pwd) || exit 10
export GIT_CEILING_DIRECTORIES="$here"
exists() { [ -e "$1" ] || [ -L "$1" ]; }
there() { exists .git; }
same() {
  if [ -L "$1" ] || [ -L "$2" ]; then [ -L "$1" ] && [ -L "$2" ] && [ "$(readlink "$1")" = "$(readlink "$2")" ]
  else [ -f "$1" ] && [ -f "$2" ] && cmp -s "$1" "$2" 2>/dev/null; fi
}
if there; then printf 'present\\n'; exit 0; fi
P=${CLONE_DIR}$claim
mkdir -m 700 "$P" || exit 10
trap 'rm -rf "$P"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
g init -q --template= "$P" >/dev/null 2>&1 && cd "$P" && g remote add origin "$url" || exit 10
if [ -n "$mirror" ]; then
  branch=$(g --git-dir="$mirror" symbolic-ref -q --short HEAD)
  [ -n "$branch" ] && g check-ref-format "refs/heads/$branch" || exit 13
  mkdir -p .git/objects/info && printf '%s\\n' "$mirror/objects" > .git/objects/info/alternates || exit 10
  tip=$(g --git-dir="$mirror" rev-parse --verify -q "refs/heads/$branch") || exit 11
  case $tip in *[!0-9a-f]*) exit 11 ;; esac
  [ \${#tip} = 40 ] || [ \${#tip} = 64 ] || exit 11
  [ "$(g cat-file -t "$tip")" = commit ] && g update-ref "refs/remotes/origin/$branch" "$tip" || exit 11
else
  branch=$(net ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" { sub("^refs/heads/", "", $2); print $2; exit }')
  [ -n "$branch" ] && g check-ref-format "refs/heads/$branch" || exit 13
  g config core.repositoryformatversion 1 && g config remote.origin.promisor true && g config remote.origin.partialclonefilter blob:none || exit 10
  if [ "$copy" = copy ]; then g config core.symlinks false || exit 10; fi
  net -c maintenance.auto=false -c gc.auto=0 fetch -q --no-tags --no-recurse-submodules --filter=blob:none origin "+refs/heads/$branch:refs/remotes/origin/$branch" || exit 11
fi
g update-ref "refs/heads/$branch" "refs/remotes/origin/$branch" && g symbolic-ref HEAD "refs/heads/$branch" && g symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$branch" || exit 12
g config "branch.$branch.remote" origin && g config "branch.$branch.merge" "refs/heads/$branch" || exit 12
net -c maintenance.auto=false -c gc.auto=0 checkout -q -f "$branch" || exit 11
auth=
sha=$(g rev-parse HEAD) || exit 12
user=$(id -u)
if [ "$user" = 0 ]; then chown -R -h "$owner" "$P" || exit 10; fi
cd "$here" || exit 10
if there; then printf 'present\\n'; exit 0; fi
if [ "$copy" = copy ]; then
  for f in "$P"/* "$P"/.[!.]* "$P"/..?*; do
    exists "$f" || continue
    [ "\${f##*/}" = .git ] && continue
    cp -a "$f" . || exit 12
  done
  cp -a "$P/.git" .git || exit 10
  printf 'cloned %s %s\\n' "$branch" "$sha"
  exit 0
fi
clash() {
  for f in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    exists "$f" || continue
    [ -z "$2" ] && [ "\${f##*/}" = .git ] && continue
    w="$2\${f##*/}"
    exists "$w" || continue
    if [ -d "$f" ] && [ ! -L "$f" ] && [ -d "$w" ] && [ ! -L "$w" ]; then clash "$f" "$w/" || return 1
    elif same "$f" "$w"; then :
    else printf 'conflict %s\\n' "$w"; return 1; fi
  done
  return 0
}
clash "$P" "" || exit 14
t=".git.agentrun-$claim" files=${CLONE_FILES}
rm -rf "$t" && cp -a "$P/.git" "$t" && mkdir "$t/$files" || { rm -rf "$t"; exit 10; }
for f in "$P"/* "$P"/.[!.]* "$P"/..?*; do
  exists "$f" || continue
  [ "\${f##*/}" = .git ] && continue
  cp -a "$f" "$t/$files/" || { rm -rf "$t"; exit 12; }
done
root="$t/$files" said="$P/.git/agentrun-said"
came() { printf 'came %s\\n' "\${1#./}"; return 15; }
folder() { [ -d "$1" ] && [ ! -L "$1" ]; }
take() {
  if there; then return 1; fi
  LC_ALL=C ln -P -- "$@" "$to/" 2>"$said" && return
  for f; do
    w="$to/\${f##*/}"
    same "$f" "$w" && continue
    if there; then return 1; fi
    exists "$f" || return 12
    LC_ALL=C ln -P -- "$f" "$to/" 2>"$said" && continue
    case $(cat "$said") in *"File exists"*) came "$w"; return ;; esac
    cat "$said" >&2
    return 16
  done
}
names() {
  from=$1 to=".\${1#"$root"}"
  set --
  for f in "$from"/* "$from"/.[!.]* "$from"/..?*; do
    exists "$f" || continue
    if folder "$f"; then continue; fi
    set -- "$@" "$f"
    if [ $# -ge 64 ]; then take "$@" || return; set --; fi
  done
  [ $# = 0 ] || take "$@"
}
make() {
  if there; then return 1; fi
  first=1
  for f; do
    if [ -n "$first" ]; then set --; first=; fi
    w=".\${f#"$root"}"
    if folder "$w"; then continue; fi
    if exists "$w"; then came "$w"; return; fi
    set -- "$@" "$w"
  done
  [ $# != 0 ] || return 0
  if mkdir -- "$@" 2>/dev/null; then
    if [ "$user" = 0 ]; then chown -h "$owner" -- "$@" || return 12; fi
    return 0
  fi
  for w; do
    if folder "$w"; then
      if [ "$user" = 0 ] && [ -O "$w" ]; then chown -h "$owner" -- "$w" || return 12; fi
    elif exists "$w"; then came "$w"; return
    else return 12; fi
  done
}
step() {
  make "$@" && under "$@" || return
  for d; do names "$d" || return; done
  rm -rf -- "$@" # A cut start leaves few files with a second name.
}
under() {
  first=1
  for d; do
    if [ -n "$first" ]; then set --; first=; fi
    for f in "$d"/* "$d"/.[!.]* "$d"/..?*; do
      folder "$f" || continue
      set -- "$@" "$f"
      if [ $# -ge 64 ]; then step "$@" || return; set --; fi
    done
  done
  [ $# = 0 ] || step "$@"
}
names "$root" && { rm -f -- "$root"/* "$root"/.[!.]* "$root"/..?* 2>/dev/null; under "$root"; }
laid=$?
if [ "$laid" -gt 1 ]; then rm -rf "$t"; exit "$laid"; fi
if [ "$laid" = 1 ] || there; then rm -rf "$t"; printf 'present\\n'; exit 0; fi
rm -rf "$t/$files" || { rm -rf "$t"; exit 10; }
if [ -n "$mirror" ]; then
  printf '%s\\n' "$borrow/objects" > "$t/objects/info/alternates" || { rm -rf "$t"; exit 10; }
  if [ "$user" = 0 ]; then chown -h "$owner" "$t/objects/info/alternates" || { rm -rf "$t"; exit 10; }; fi
fi
if there; then rm -rf "$t"; printf 'present\\n'; exit 0; fi
printf 'cloned %s %s\\n' "$branch" "$sha"
`;

/** A clone's id (randomUUID) as a shell pattern: a name of this form alone is a clone's own. */
const CLONE_ID = [8, 4, 4, 4, 12].map((length) => "[0-9a-f]".repeat(length)).join("-");

/** The name of a clone's own folder in the workspace, until it is .git. */
const CLONE_ASIDE = /^\.git\.agentrun-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Another start may be at work: how long what it makes last is waited for, and how often it is looked for. */
const OTHER_MS = 5_000;
const OTHER_LOOK_MS = 250;

/** `path` of the workspace waited for: until it is there, OTHER_MS is over, or a stop (which throws). */
async function comesSoon(workspace: Workspace, path: string, signal: AbortSignal | undefined): Promise<boolean> {
  for (const until = Date.now() + OTHER_MS; ;) {
    if ((await workspace.stat(path).catch(() => undefined)) !== undefined) return true;
    if (Date.now() >= until) return false;
    await sleep(OTHER_LOOK_MS, undefined, { signal });
  }
}

/** How long LAND_SCRIPT may take: a rename, and the removal of what cut clones left. */
const LAND_MS = 60_000;

/** The clone's .git put in place, an exec of its own once CLONE_SCRIPT's has answered, in the workspace's root: $1 the
 *  clone's id. "present" when a .git is there: this clone's own goes. mv -T never moves it into a folder that came
 *  meanwhile. Once this clone's .git stands ("landed"), what other clones left under their own names goes too, and not
 *  before: one may be another pane's, still being made. Exit 10: it could not be put in place. */
const LAND_SCRIPT = `set -u
t=".git.agentrun-$1"
there() { [ -e .git ] || [ -L .git ]; }
if ! there; then
  [ -d "$t" ] && [ ! -L "$t" ] || exit 10
  if mv -T -- "$t" .git; then
    for f in .git.agentrun-${CLONE_ID}; do
      if [ -d "$f" ] && [ ! -L "$f" ]; then rm -rf -- "$f"; fi
    done
    printf 'landed\\n'
    exit 0
  fi
  there || exit 10
fi
rm -rf -- "$t"
printf 'present\\n'
`;

/** The clone's words for a pane's first thread, once it is cloned or found. */
function repoNote(repo: string | undefined, said: string): string {
  return `This workspace is the agent's own: every pane of the agent works in it, and what is here stays between them. ${said}${repo ? ` ${PUSH_WORDS}` : ""}`;
}

/** What is said of a .git that stands, `kind` what it is: a folder with no HEAD is another start's still at work, or one
 *  cut short. */
async function standing({ workspace, repo, signal }: AgentRepoOptions, kind: string | undefined): Promise<AgentRepoNote> {
  if (kind === "dir" && !(await comesSoon(workspace, ".git/HEAD", signal))) return { cloned: false, note: repoNote(repo, "Its .git has no HEAD, so git takes it for no repository: an earlier clone into it was cut short. Remove .git, and the server clones the repository again when the next pane starts.") };
  return { cloned: false, note: repoNote(repo, "It holds a git repository (.git), so the server cloned nothing into it.") };
}

type CloneOptions = AgentRepoOptions & { readonly execIn?: CloneExecIn };

/** The agent's repository cloned into its workspace's root, once: nothing when a .git is there. Where it cannot borrow from
 *  the workspace's mirror, it is cloned from GitHub instead, once, as with no mirror, in what is left of the one time both
 *  have. Never throws for a clone that could not be made (a stop's abort aside): the pane's first thread is told why. */
export async function cloneAgentRepo(options: CloneOptions): Promise<AgentRepoNote> {
  const deadline = Date.now() + (options.timeoutMs ?? CHECKOUT_MS);
  const got = await cloneOnce(options);
  if (!("unborrowed" in got)) return got;
  options.say?.(`the clone did not borrow from the workspace's mirror, so it is made from GitHub: ${got.unborrowed}`);
  options.signal?.throwIfAborted();
  const { mirror: _, ...rest } = options;
  const left = deadline - Date.now();
  if (left <= 0) return { cloned: false, note: repoNote(options.repo, `The repository ${options.repo} could not be cloned into it in its time, so it holds no repository yet: the server clones it again when the next pane starts while there is no .git.`) };
  const again = await cloneOnce({ ...rest, timeoutMs: left });
  if ("unborrowed" in again) throw new Error("a clone with no mirror borrows from none");
  return again;
}

/** One clone. "unborrowed": why the clone from the workspace's mirror was not made, with nothing of it left in the
 *  workspace but whole files of the repository's, and no .git there. */
async function cloneOnce(options: CloneOptions): Promise<AgentRepoNote | { readonly unborrowed: string }> {
  const { workspace, repo } = options;
  const at = await workspace.stat(".git").catch((error: unknown) => {
    if (isWorkspaceError(error) && error.code === "ESCAPE") return { kind: "link" as const };
    throw error;
  });
  if (at !== undefined) {
    return standing(options, at.kind);
  }
  if (repo === undefined || !REPO_NAME.test(repo)) return { cloned: false, note: repoNote(undefined, "The agent names no repository (its definition's repo, or the one its GitHub triggers bind it to), so nothing was cloned into it.") };
  const web = (options.web ?? GITHUB_WEB).replace(/\/+$/, "");
  // Another start's .git, or the agent's own, stands by now.
  const present = async (): Promise<AgentRepoNote> => standing(options, (await workspace.stat(".git").catch(() => undefined))?.kind);
  const failed = (why: string): AgentRepoNote => ({ cloned: false, note: repoNote(repo, `The repository ${repo} could not be cloned into it (${why}), so it holds no repository yet: the server clones it again when the next pane starts while there is no .git.`) });
  const conflicted = (path: string): AgentRepoNote => {
    const named = path.length > 200 ? `${path.slice(0, 200)}...` : path;
    return failed(`the workspace already holds ${named}, which the repository has too, with other contents: nothing was copied, so none of the workspace's files was written over. Move ${named} aside`);
  };
  // Mode 1: this clone's own .git, not whole.
  const half = (why: string): AgentRepoNote => ({ cloned: false, note: repoNote(repo, `The repository ${repo} could not be cloned into it (its .git could not be copied whole: ${why}). That .git has no HEAD, so git takes it for no repository. Remove .git, and the server clones the repository again when the next pane starts.`) });
  const cameSince = (path: string): AgentRepoNote => {
    const named = path.length > 200 ? `${path.slice(0, 200)}...` : path;
    return failed(`${named}, which the repository has too, came into the workspace with other contents while it was cloned: none of the workspace's files was written over. Move ${named} aside`);
  };
  // Where the region runs no command: the computer first, so no token is made for a clone that has nowhere to run.
  let box: { readonly workspace: Workspace; release(): Promise<void> } | undefined;
  if (options.execIn) {
    try {
      box = await options.execIn();
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return failed(`no computer could be started to clone it in: ${tail(String((error as Error)?.message ?? error), [])}`);
    }
  }
  const folder = localFolderOf(workspace);
  const local = options.execIn === undefined && folder !== undefined && localMaker(workspace) !== undefined;
  // Borrowed from the workspace's mirror, where Archil's exec runs it: the mirror is mounted beside the workspace, and
  // no token is made, since nothing is fetched from GitHub.
  const borrow = options.mirror !== undefined && box === undefined && !local ? options.mirror : undefined;
  const got = borrow !== undefined ? { header: "", secrets: [], why: "" } as Awaited<ReturnType<typeof tokenFor>> : await tokenFor(options.mint, repo, { contents: "read" });
  if (got.secrets.length) options.hold?.(got.secrets);
  const claim = randomUUID();
  const timeoutMs = options.timeoutMs ?? CHECKOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let made: string | undefined;
  let result: ExecResult;
  // The clone's command is the token's one use: it goes once that has ended, whatever became of it, and once. A runner
  // killed mid-clone leaves it to expire within its hour.
  let revoked = false;
  const revoke = async (): Promise<void> => {
    if (revoked) return;
    revoked = true;
    if (got.token && options.revoke) await options.revoke(got.token).catch(() => {});
  };
  // What a clone that did not end well says: another start's .git may stand by now, and may be why.
  const unless = async (said: AgentRepoNote): Promise<AgentRepoNote> => ((await workspace.stat(".git").catch(() => undefined)) === undefined ? said : present());
  // The same for contents another start may have laid, where its .git has no name yet.
  const unlessSoon = async (said: AgentRepoNote): Promise<AgentRepoNote> => {
    if ((await workspace.list("").catch(() => [])).some((entry) => entry.kind === "dir" && CLONE_ASIDE.test(entry.name))) await comesSoon(workspace, ".git", options.signal);
    return unless(said);
  };
  // Of a borrowed clone alone: whether its own command is over, and what is said where that failed.
  let cloned = false;
  const unborrowed = async (why: string): Promise<AgentRepoNote | { readonly unborrowed: string }> => {
    if ((await workspace.stat(".git").catch(() => ({ kind: "link" as const }))) !== undefined) return present();
    try {
      await workspace.remove(`.git.agentrun-${claim}`, { recursive: true, force: true });
    } catch (error) {
      options.signal?.throwIfAborted();
      return failed(`what a first try left could not be removed: ${tail(String((error as Error)?.message ?? error), [])}`);
    }
    return { unborrowed: why };
  };
  try {
    options.signal?.throwIfAborted();
    const runIn = box ? box.workspace : local ? localWorkspace((made = await mkdtemp(join(tmpdir(), "agentrun-clone-")))) : workspace;
    const borrowing = borrow === undefined ? [] : [`/mnt/archil/${MIRROR_MOUNT}`, `${WORKSPACE_VIEW}/${borrow}`];
    result = await runIn.exec(["sh", "-c", CLONE_SCRIPT, "sh", `${web}/${repo}.git`, `${web}/`, claim, local ? "copy" : "in-place", CLONE_OWNER, ...borrowing], { env: checkoutEnv(), stdin: Buffer.from(`${got.header}\n`, "utf8"), secretStdin: true, timeoutMs, ...(borrow === undefined ? {} : { mounts: { [MIRROR_MOUNT]: borrow } }), ...(options.signal ? { signal: options.signal } : {}) });
    cloned = true;
    await revoke();
    // Only once the clone's command has answered well: its .git takes its name.
    if (!local && !result.timedOut && result.code === 0 && Buffer.from(result.stdout).toString("utf8").startsWith("cloned ")) {
      const land = await runIn.exec(["sh", "-c", LAND_SCRIPT, "sh", claim], { env: checkoutEnv(), timeoutMs: LAND_MS, ...(options.signal ? { signal: options.signal } : {}) });
      const said = Buffer.from(land.stdout).toString("utf8").trim();
      if (said === "present") return await present();
      if (land.timedOut || land.code !== 0 || said !== "landed") return await unless(failed("its .git could not be put in place"));
    }
  } catch (error) {
    await revoke();
    if (made) await rm(made, { recursive: true, force: true });
    if (options.signal?.aborted) throw error;
    if (borrow !== undefined && !cloned) return await unborrowed(`its command could not run: ${tail(String((error as Error)?.message ?? error), [])}`);
    return await unless(failed(`the clone could not run: ${tail(String((error as Error)?.message ?? error), got.secrets)}`));
  } finally {
    await box?.release().catch(() => {});
  }
  try {
    if (result.timedOut) return await unless(failed(`it took more than ${Math.round(timeoutMs / 1000)} s`));
    if (result.code !== 0) {
      const path = Buffer.from(result.stdout).toString("utf8").trim();
      if (result.code === 14) return await unlessSoon(conflicted(path.replace(/^conflict /, "")));
      if (result.code === 15) return await unlessSoon(cameSince(path.replace(/^came /, "")));
      if (borrow !== undefined && result.code !== 16) {
        options.signal?.throwIfAborted();
        return await unborrowed(`exit ${result.code ?? result.signal}: ${tail(result.stderr, [])}`);
      }
      const step = result.code === 10 ? "its folder could not be made" : result.code === 11 ? `${web}/${repo} did not give its default branch${got.token ? "" : `, fetched with no token: ${got.why}`}` : result.code === 12 ? "its default branch could not be checked out" : result.code === 16 ? "the workspace's disk could not give its files their names without the risk of writing over others" : result.code === 13 ? `${web}/${repo} named no default branch${got.token ? "" : `, asked with no token: ${got.why}`}` : `git ended with ${result.code ?? result.signal}`;
      const said = tail(result.stderr, got.secrets);
      return await unless(failed(said ? `${step}: ${said}` : step));
    }
    const [what = "", branch = "", sha = ""] = Buffer.from(result.stdout).toString("utf8").trim().split(/\s+/);
    if (what === "present") return await present();
    if (made !== undefined) {
      // A .git that appeared while the clone ran (another pane's, the agent's own) is the workspace's: nothing is copied.
      if ((await workspace.stat(".git").catch(() => ({ kind: "link" }))) !== undefined) return await present();
      try {
        const clash = await clashOf(workspace, made, "");
        if (clash !== undefined) return conflicted(clash);
        const laid = await copyInto(workspace, made, options.signal, deadline);
        if (laid === "present") return await present();
        if (laid !== undefined && "half" in laid) {
          options.signal?.throwIfAborted();
          return (await workspace.stat(".git/HEAD").catch(() => undefined)) === undefined ? half(tail(String((laid.half as Error)?.message ?? laid.half), got.secrets)) : await present();
        }
        if (laid !== undefined) return await unless(cameSince(laid.came));
      } catch (error) {
        if (options.signal?.aborted) throw error;
        return await unless(failed(`it could not be copied into the workspace: ${tail(String((error as Error)?.message ?? error), got.secrets)}`));
      }
    }
    const at_ = /^[0-9a-f]{40,64}$/.test(sha) ? `, at ${sha}` : "";
    if (borrow !== undefined) return { cloned: true, note: repoNote(repo, `The server cloned the repository ${repo} into it when this pane started: its default branch ${branch}${at_}, a local branch tracking origin (${web}/${repo}). It borrows every object from the workspace's mirror of the repository at ${WORKSPACE_VIEW}/${borrow} (git's alternates), so the whole history is here and its .git holds only what this workspace adds.`) };
    return { cloned: true, note: repoNote(repo, `The server cloned the repository ${repo} into it when this pane started: its default branch ${branch}${at_}, a local branch tracking origin (${web}/${repo}). It is a partial clone: the branch's whole history, each file's contents fetched from origin when git first needs them (which works only for a public repository, since no credential is kept here).`) };
  } finally {
    if (made) await rm(made, { recursive: true, force: true });
  }
}

/** Mode 1, before anything is copied: the first path of the clone in private folder `from` (its .git aside) the workspace
 *  holds already, as CLONE_SCRIPT's clash judges it: a folder on both sides is looked into, and a file on both sides with
 *  the same bytes (a link in the clone: its target's words, as copyInto writes it) is none. Undefined: none. */
async function clashOf(workspace: Workspace, from: string, rel: string): Promise<string | undefined> {
  for (const name of (await readdir(join(from, rel))).sort()) {
    const child = rel === "" ? name : `${rel}/${name}`;
    if (child === ".git") continue;
    const there = await workspace.stat(child).catch((error: unknown) => {
      if (isWorkspaceError(error) && error.code === "ESCAPE") return { kind: "link" as const, size: -1 };
      throw error;
    });
    if (there === undefined) continue;
    const at = await lstat(join(from, child));
    if (at.isDirectory() && there.kind === "dir") {
      const inner = await clashOf(workspace, from, child);
      if (inner !== undefined) return inner;
      continue;
    }
    if (await sameFile(workspace, child, join(from, child))) continue;
    return child;
  }
  return undefined;
}

/** Whether the workspace has at `rel` what copyInto writes for this machine's `path`: a file of the same bytes, for a
 *  link one of its target's words. */
async function sameFile(workspace: Workspace, rel: string, path: string): Promise<boolean> {
  const there = await workspace.stat(rel).catch((error: unknown) => {
    if (isWorkspaceError(error) && error.code === "ESCAPE") return undefined;
    throw error;
  });
  if (there?.kind !== "file") return false;
  const at = await lstat(path);
  if (at.isSymbolicLink()) {
    const ours = Buffer.from(await readlink(path), "utf8");
    return ours.length === there.size && Buffer.from(await workspace.read(rel)).equals(ours);
  }
  return at.isFile() && at.size === there.size && (await sameBytes(workspace, rel, path, at.size));
}

/** Bytes read from a workspace at once: under every Workspace's own bound on a read (a local one's is 64 MiB). */
const CHUNK = 32 * 1024 * 1024;

/** Whether the workspace's file `rel` and this machine's file `path`, both `size` bytes, hold the same bytes: compared a
 *  chunk at a time, so a file of any size is read in bounded pieces. */
async function sameBytes(workspace: Workspace, rel: string, path: string, size: number): Promise<boolean> {
  const ours = await open(path, "r");
  try {
    const mine = Buffer.alloc(Math.min(CHUNK, Math.max(size, 1)));
    for (let offset = 0; offset < size; offset += CHUNK) {
      const length = Math.min(CHUNK, size - offset);
      const theirs = await workspace.read(rel, { offset, length });
      const { bytesRead } = await ours.read(mine, 0, length, offset);
      if (bytesRead !== length || theirs.length !== length || !mine.subarray(0, length).equals(theirs)) return false;
    }
    return true;
  } finally {
    await ours.close();
  }
}

/** Mode 1: the clone in private folder `from` copied into the workspace's root through its Workspace, which follows no
 *  link: the tree first, then .git, its HEAD last (until it is there, git takes the folder for no repository). Each file
 *  a regular one (executable where git made it so), a link as a file of its target's words (the repository checks links
 *  out as files: core.symlinks false), and each made only where nothing is (writeNew), so nothing in the workspace is
 *  written over, by a start in another process either. "present": another start's .git stands, or it made .git/config
 *  first, and nothing more was copied; `came`: a path with other contents that was not there at clashOf's look; `half`:
 *  why the .git this start began was not finished. */
async function copyInto(workspace: Workspace, from: string, signal: AbortSignal | undefined, deadline: number): Promise<"present" | { readonly came: string } | { readonly half: unknown } | undefined> {
  const make = localMaker(workspace)!;
  const cut = (): void => {
    signal?.throwIfAborted();
    if (Date.now() > deadline) throw new Error("the copy into the workspace ran past the clone's time");
  };
  const put = async (rel: string): Promise<boolean> => {
    cut();
    const path = join(from, rel);
    const at = await lstat(path);
    if (at.isFile()) return make(rel, await readFile(path), { executable: (at.mode & 0o100) !== 0 });
    if (at.isSymbolicLink()) return make(rel, await readlink(path));
    throw new Error(`${rel} in the clone is neither a file nor a folder`);
  };
  /** Every file under `rel` but those in `skip`, `each` told of one that was there already: what it returns ends the copy. */
  const copy = async <T>(rel: string, skip: readonly string[], before: () => Promise<T | undefined>, each: (child: string) => Promise<T | undefined>): Promise<T | undefined> => {
    for (const name of (await readdir(join(from, rel))).sort()) {
      const child = rel === "" ? name : `${rel}/${name}`;
      if (skip.includes(child)) continue;
      const stop = await before();
      if (stop !== undefined) return stop;
      if ((await lstat(join(from, child))).isDirectory()) {
        await workspace.mkdir(child);
        const inner = await copy(child, skip, before, each);
        if (inner !== undefined) return inner;
      } else if (!(await put(child))) {
        const there = await each(child);
        if (there !== undefined) return there;
      }
    }
    return undefined;
  };
  const stands = async (): Promise<"present" | undefined> => ((await workspace.stat(".git").catch(() => ({ kind: "link" }))) === undefined ? undefined : "present");
  const tree = await copy<"present" | { readonly came: string }>("", [".git"], stands, async (child) => ((await sameFile(workspace, child, join(from, child))) ? undefined : { came: child }));
  if (tree !== undefined) return tree;
  const theirs = async (child: string): Promise<undefined> => { throw new Error(`${child} was there already`); };
  await workspace.mkdir(".git");
  try {
    if (!(await put(".git/config"))) return "present";
    await copy(".git", [".git/config", ".git/HEAD"], async () => undefined, theirs);
    if (!(await put(".git/HEAD"))) await theirs(".git/HEAD");
    return undefined;
  } catch (half) {
    return { half };
  }
}

// ---- the push ----------------------------------------------------------------------------------------------------------

/** The push's script: $1 the folder holding the repository to copy (a .git, or a copy of its objects, refs, packed-refs
 *  and HEAD), $2 the remote's URL (no credential), $3 the URL prefix the header is for, $4 the push's id, $5 the branch to
 *  push to (empty: the current branch's own name), $6 (EXPERIMENTAL) the workspace's mirror as the exec mounts it, which
 *  the copy borrows from in place of the alternates the workspace names. Its stdin's first line is an Authorization header. It copies the
 *  repository into a bare one of its own in /tmp (its config the script's: no hook, alternates or link), and pushes HEAD
 *  there, not forced, from inside $P (no git of it runs in the workspace). Exit codes: 10 the copy, 11 GitHub (ls-remote or the push), 12 no commit at HEAD, 13 no branch to
 *  push to (a detached HEAD with none given, or a name git refuses), 15 the default branch. Prints "pushed <branch> <sha>
 *  <default branch>". */
const PUSH_SCRIPT = `set -u
src=$1 url=$2 scope=$3 claim=$4 branch=$5 mirror=\${6:-}
IFS= read -r auth || true
${GIT_CALLS}
here=$(pwd) || exit 10
export GIT_CEILING_DIRECTORIES="$here"
[ -d "$src" ] && [ ! -L "$src" ] && [ -d "$src/objects" ] && [ ! -L "$src/objects" ] || exit 10
P=${PUSH_DIR}$claim
mkdir -m 700 "$P" || exit 10
trap 'rm -rf "$P"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
g init -q --bare --template= "$P/repo.git" >/dev/null 2>&1 || exit 10
R="$P/repo.git"
rm -rf "$R/objects" "$R/refs" || exit 10
cp -R -P "$src/objects" "$R/objects" || exit 10
if [ -d "$src/refs" ] && [ ! -L "$src/refs" ]; then cp -R -P "$src/refs" "$R/refs" || exit 10; else mkdir -p "$R/refs/heads" "$R/refs/tags" || exit 10; fi
for f in packed-refs shallow; do if [ -f "$src/$f" ] && [ ! -L "$src/$f" ]; then cp -P "$src/$f" "$R/$f" || exit 10; fi; done
[ -f "$src/HEAD" ] && [ ! -L "$src/HEAD" ] && cp -P "$src/HEAD" "$R/HEAD" || exit 12
find "$R" -type l -exec rm -f {} + || exit 10
rm -f "$R/objects/info/alternates" "$R/objects/info/http-alternates" || exit 10
if [ -n "$mirror" ]; then [ -d "$mirror/objects" ] && printf '%s\\n' "$mirror/objects" > "$R/objects/info/alternates" || exit 10; fi
cd "$P" || exit 10
r() { g --git-dir="$R" "$@"; }
r config core.repositoryformatversion 1 && r remote add origin "$url" && r config remote.origin.promisor true && r config remote.origin.partialclonefilter blob:none || exit 10
sha=$(net --git-dir="$R" rev-parse --verify -q "HEAD^{commit}") || exit 12
if [ -z "$branch" ]; then branch=$(r symbolic-ref -q --short HEAD) || exit 13; fi
r check-ref-format "refs/heads/$branch" || exit 13
default=$(net --git-dir="$R" ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" { sub("^refs/heads/", "", $2); print $2; exit }')
[ -n "$default" ] || exit 11
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
[ "$(lower "$branch")" = "$(lower "$default")" ] && { printf 'default %s\\n' "$default"; exit 15; }
net --git-dir="$R" -c maintenance.auto=false -c gc.auto=0 push -q --no-verify origin "$sha:refs/heads/$branch" || exit 11
auth=
printf 'pushed %s %s %s\\n' "$branch" "$sha" "$default"
`;

/** A push's answer: what was pushed where, or why not, in words the agent reads. */
export type PushAnswer = { readonly ok: true; readonly branch: string; readonly sha: string; readonly base: string; readonly text: string } | { readonly ok: false; readonly text: string };

export type PushOptions = AgentRepoOptions & {
  /** The branch to push to: absent, the workspace's current branch's own name. */
  readonly branch?: string;
  /** Where the push runs: Archil's exec on the disk ("disk", Mode 2 with exec), or this machine on a copy read through
   *  the Workspace ("copy": Mode 1, and Mode 2 where the region runs no command). */
  readonly where: "disk" | "copy";
};

/** The workspace's HEAD pushed to the run's repository, as PUSH_SCRIPT pushes it. Never throws for a push that could not
 *  be made (a stop's abort aside): the answer says why. */
export async function pushBranch(options: PushOptions): Promise<PushAnswer> {
  const { workspace, repo } = options;
  if (repo === undefined || !REPO_NAME.test(repo)) return { ok: false, text: "Nothing was pushed: this agent names no repository (its definition's repo, or the one its GitHub triggers bind it to)." };
  if (options.branch !== undefined && (typeof options.branch !== "string" || options.branch === "" || options.branch.length > 255 || options.branch.startsWith("refs/"))) return { ok: false, text: "Nothing was pushed: branch is a branch's short name (feature-x), never a ref (refs/heads/feature-x)." };
  const git = await workspace.stat(".git").catch(() => undefined);
  if (git?.kind !== "dir") return { ok: false, text: "Nothing was pushed: this workspace has no .git folder (a .git that is a file or a link is not pushed from)." };
  const web = (options.web ?? GITHUB_WEB).replace(/\/+$/, "");
  const got = await tokenFor(options.mint, repo, { contents: "write" });
  if (!got.token) return { ok: false, text: `Nothing was pushed: the server could not make a token to push to ${repo} (${got.why}).` };
  options.hold?.(got.secrets);
  const claim = randomUUID();
  const timeoutMs = options.timeoutMs ?? CHECKOUT_MS;
  let made: string | undefined;
  let result: ExecResult;
  // Once its command was sent, a push that gave no whole answer may have reached the repository.
  let sent = false;
  const unknown = (why: string): PushAnswer => ({ ok: false, text: `It is not known whether the push reached ${repo}: ${why}. Look at the branch there before pushing again.` });
  try {
    let runIn: Workspace = workspace;
    let src = ".git";
    if (options.where === "copy") {
      made = await mkdtemp(join(tmpdir(), "agentrun-push-"));
      src = join(made, "git");
      await copyGitOut(workspace, src, options.signal, Date.now() + timeoutMs);
      runIn = localWorkspace(made);
      src = "git";
    }
    // On the disk, a repository that borrows from the workspace's mirror pushes from a copy that borrows from the server's
    // own mount of that mirror (borrowedMirror). A copy read out to this machine (while the pane's sandbox holds the
    // folder, or where the region runs no exec) has no mirror: the objects it lacks (a borrowed HEAD, a base's history),
    // its git fetches from origin with the push's token, as a partial clone's would.
    const mirror = options.where === "disk" ? await borrowedMirror(workspace, repo) : undefined;
    sent = true;
    result = await runIn.exec(["sh", "-c", PUSH_SCRIPT, "sh", src, `${web}/${repo}.git`, `${web}/`, claim, options.branch ?? "", ...(mirror === undefined ? [] : [`/mnt/archil/${MIRROR_MOUNT}`])], { env: checkoutEnv(), stdin: Buffer.from(`${got.header}\n`, "utf8"), secretStdin: true, timeoutMs, ...(mirror === undefined ? {} : { mounts: { [MIRROR_MOUNT]: mirror } }), ...(options.signal ? { signal: options.signal } : {}) });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const why = tail(String((error as Error)?.message ?? error), got.secrets);
    if (sent && isWorkspaceError(error) && (error.code === "UNAVAILABLE" || error.code === "TIMEOUT")) return unknown(why.replace(/\.$/, ""));
    return { ok: false, text: `Nothing was pushed: the push could not run: ${why}` };
  } finally {
    if (options.revoke) await options.revoke(got.token).catch(() => {});
    if (made) await rm(made, { recursive: true, force: true });
  }
  const out = Buffer.from(result.stdout).toString("utf8").trim().split(/\s+/);
  if (result.timedOut) return unknown(`it took more than ${Math.round(timeoutMs / 1000)} s and was cut`);
  if (result.code === 15) return { ok: false, text: `Nothing was pushed: ${options.branch ?? "the current branch"} is ${repo}'s default branch (${out[1] ?? "its HEAD"}), which push_branch never pushes to. Commit on a branch of its own (git switch -c <name>), then push that.` };
  if (result.code !== 0) {
    const step = result.code === 10 ? "the repository could not be copied out of the workspace" : result.code === 11 ? `${web}/${repo} did not take the push (a branch that moved on GitHub is never pushed over: fetch, rebase or merge it first)` : result.code === 12 ? "HEAD names no commit" : result.code === 13 ? "there is no branch to push to (HEAD is detached: give branch, or switch to a branch)" : `git ended with ${result.code ?? result.signal}`;
    const said = tail(result.stderr, got.secrets);
    return { ok: false, text: `Nothing was pushed: ${step}${said ? `: ${said}` : ""}.` };
  }
  const [, branch = "", sha = "", base = ""] = out;
  return { ok: true, branch, sha, base, text: `Pushed ${sha} to ${repo}'s branch ${branch} (${web}/${repo}/tree/${branch}). Its default branch is ${base}: open_pull_request opens a pull request from ${branch} into it.` };
}

/** The agent's .git's objects, refs, packed-refs and HEAD, read through its Workspace (which follows no link: a link
 *  there is left out) into `to`, a private folder of this machine's. Its config, hooks, index and the rest stay. */
async function copyGitOut(workspace: Workspace, to: string, signal: AbortSignal | undefined, deadline: number): Promise<void> {
  const cut = (): void => {
    signal?.throwIfAborted();
    if (Date.now() > deadline) throw new Error("the copy out of the workspace ran past the push's time");
  };
  // Each chunk goes to the file as it is read, so a pack of any size holds one chunk in memory at a time.
  const file = async (rel: string, size: number): Promise<void> => {
    const out = await open(join(to, rel.slice(".git/".length)), "w", 0o600);
    try {
      for (let offset = 0; offset < size || offset === 0; offset += CHUNK) {
        cut();
        const part = await workspace.read(rel, { offset, length: CHUNK });
        for (let written = 0; written < part.length; ) written += (await out.write(part, written, part.length - written)).bytesWritten;
        if (part.length < CHUNK) break;
      }
    } finally {
      await out.close();
    }
  };
  const tree = async (rel: string): Promise<void> => {
    await mkdir(join(to, rel.slice(".git/".length)), { recursive: true, mode: 0o700 });
    for (const entry of await workspace.list(rel)) {
      cut();
      const child = `${rel}/${entry.name}`;
      const at = await workspace.stat(child).catch(() => undefined);
      if (at?.kind === "dir") await tree(child);
      else if (at?.kind === "file") await file(child, at.size);
    }
  };
  await mkdir(to, { recursive: true, mode: 0o700 });
  for (const name of ["objects", "refs"]) {
    const at = await workspace.stat(`.git/${name}`).catch(() => undefined);
    if (at?.kind === "dir") await tree(`.git/${name}`);
  }
  for (const name of ["packed-refs", "shallow", "HEAD"]) {
    const at = await workspace.stat(`.git/${name}`).catch(() => undefined);
    if (at?.kind === "file") await file(`.git/${name}`, at.size);
  }
}

// ---- the pull request --------------------------------------------------------------------------------------------------

/** EXPERIMENTAL: a pull request from `branch` (one a push of this claim made) into `base` (absent: the default branch the
 *  push read), through GitHub's REST API, with the App's token for the repository, pull requests write alone, revoked
 *  after. Never throws: the answer says why. */
export async function openPullRequest(options: { readonly repo: string | undefined; readonly mint?: GithubAppMint; readonly revoke?: (token: string) => Promise<void>; readonly hold?: (secrets: readonly string[]) => void; readonly api?: string; readonly signal?: AbortSignal }, pull: { readonly branch: string; readonly base: string; readonly title: string; readonly body: string }): Promise<{ ok: true; number: number; url: string; text: string } | { ok: false; text: string }> {
  const { repo } = options;
  if (repo === undefined || !REPO_NAME.test(repo)) return { ok: false, text: "No pull request was opened: this agent names no repository." };
  const got = await tokenFor(options.mint, repo, { pull_requests: "write" });
  if (!got.token) return { ok: false, text: `No pull request was opened: the server could not make a token for ${repo} (${got.why}).` };
  options.hold?.(got.secrets);
  try {
    const opened = await openPull(options.api ?? GITHUB_API, got.token, repo, { branch: pull.branch, base: pull.base }, { title: pull.title, body: pull.body }, options.signal);
    return { ok: true, number: opened.number, url: opened.url, text: `Opened pull request #${opened.number} from ${pull.branch} into ${pull.base}: ${opened.url}` };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { ok: false, text: `No pull request was opened: ${tail(String((error as Error)?.message ?? error), got.secrets)}` };
  } finally {
    if (options.revoke) await options.revoke(got.token).catch(() => {});
  }
}
