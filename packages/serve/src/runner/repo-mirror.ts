// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the run's repository kept as a full bare mirror on its workspace's
// disk, at repos/<owner>/<name>.git (workspace/workspace-disk.ts's repos/), which only the server writes. It is the
// object store every pane of the workspace is to borrow from (git clone --shared, which a blob-less mirror breaks), so
// it is whole and never loses an object: nothing here runs gc or prunes, git's own auto gc and maintenance are off in the
// mirror's config, and the one repack (MIRROR_PACKS) rolls packs together without dropping any object.
//
// keepRepoMirror runs at each pane's claim, beside the agent's clone (agent-repo.ts), with that clone's machinery: one
// exec of Archil's on the disk that mounts the mirror's folder alone (and its spill folder beside it,
// archil.ts spillFolderOf), held for the exec, so two panes' fetches take turns. The App's token for that one
// repository, contents read alone, goes in on stdin as an Authorization header in the environment of the git calls
// that reach GitHub (pr-checkout.ts GIT_CALLS), marked secret so it never lands on the disk (workspace.ts
// ExecOptions.secretStdin), and is revoked once the fetch is done. Nothing of it runs in a pane's
// computer. Fails closed: with no App, or a token GitHub does not give, nothing runs; a fetch that fails or is cut
// updates no ref, and its half-written pack is removed at the next run.
//
// What the mirror holds: the branches and tags alone (refs/heads, refs/tags), never GitHub's refs/pull, and HEAD on the
// default branch. A branch or tag deleted at GitHub leaves the mirror's refs (fetch --prune), but its objects stay, as a
// force-push's old commits do: the mirror only grows. That growth is unbounded here (measured on a busy repository: 203 MiB
// of branches and tags, 867 MiB with the heads of its 5,151 pull requests over 11 weeks); nothing reads the mirror yet.
import { CHECKOUT_MS, checkoutEnv, GIT_CALLS, tail } from "./pr-checkout.js";
import { GITHUB_WEB } from "../github.js";
import { agentRepoIssue } from "../run-repo.js";
import { isWorkspaceError, type Workspace } from "../workspace/workspace.js";
import { WORKSPACE_VIEW } from "@parcha/agentrun-computer";
import { tokenFor, type AgentRepoOptions } from "./agent-repo.js";

/** Repository `repo`'s mirror on its workspace's disk, as a key from the root; undefined for a name the server never
 *  builds a URL from (run-repo.ts agentRepoIssue). */
export function mirrorKey(repo: string): string | undefined {
  return agentRepoIssue(repo) === undefined ? `repos/${repo}.git` : undefined;
}

/** What one keep did: the mirror made or fetched (its default branch, its size in KiB and its pack count, as the exec
 *  measured them), or why not. */
export type MirrorKept =
  | { readonly ok: true; readonly made: boolean; readonly branch: string; readonly kib: number; readonly packs: number; readonly madeKib: number }
  | { readonly ok: false; readonly why: string };

/** The script, run as the exec's user at the mirror's folder: $1 the remote's URL (no credential), $2 the URL prefix the
 *  header is for. Its stdin's first line is the Authorization header. Exit 10: the folder or the config; 11: the fetch;
 *  12: HEAD; 13: no default branch; 14: the folder holds something that is not a bare repository (named: "foreign
 *  <name>"), which is left as it is. Else one line: "made|fetched <branch> <KiB> <packs>". */
/** Past this many packs (each fetch writes one: fetch.unpackLimit 1, so the disk holds few files), a keep rolls the small
 *  ones into one (git repack --geometric=2 -d): it packs every object of the packs it rolls, reachable or not, and
 *  deletes only those packs, so no object is lost and the count stays near log2 of the mirror's size. */
export const MIRROR_PACKS = 16;

export const MIRROR_SCRIPT = `set -u
url=$1 scope=$2
IFS= read -r auth || true
${GIT_CALLS}
umask 022
here=$(pwd) || exit 10
export GIT_DIR="$here" GIT_CEILING_DIRECTORIES="\${here%/*}"
made=fetched
if [ ! -f HEAD ]; then
  for f in * .[!.]* ..?*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    case $f in config|objects|refs|packed-refs|description|info|hooks) ;; *) printf 'foreign %s\\n' "$f"; exit 14 ;; esac
  done
  made=made
  g init -q --bare --template= "$here" >/dev/null 2>&1 || exit 10
fi
[ "$(g rev-parse --is-bare-repository 2>/dev/null)" = true ] || { printf 'foreign HEAD\\n'; exit 14; }
rm -f objects/pack/tmp_* objects/pack/.tmp-* 2>/dev/null
for kv in "remote.origin.url=$url" gc.auto=0 maintenance.auto=false gc.pruneExpire=never gc.reflogExpireUnreachable=never fetch.unpackLimit=1 transfer.unpackLimit=1 core.logAllRefUpdates=false; do
  g config "\${kv%%=*}" "\${kv#*=}" || exit 10
done
g config --unset-all remote.origin.fetch 2>/dev/null
g config --add remote.origin.fetch '+refs/heads/*:refs/heads/*' && g config --add remote.origin.fetch '+refs/tags/*:refs/tags/*' || exit 10
branch=$(net ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" { sub("^refs/heads/", "", $2); print $2; exit }')
[ -n "$branch" ] && g check-ref-format "refs/heads/$branch" || exit 13
net -c maintenance.auto=false -c gc.auto=0 fetch -q --prune --no-recurse-submodules origin || exit 11
auth=
g symbolic-ref HEAD "refs/heads/$branch" || exit 12
count() { packs=0; for p in objects/pack/*.pack; do [ -e "$p" ] && packs=$((packs + 1)); done; }
count
if [ "$packs" -gt ${MIRROR_PACKS} ]; then g repack -q -d --geometric=2 --no-write-bitmap-index >/dev/null 2>&1 || true; count; fi
kib=$(du -sk . | cut -f1)
madekib=$(g config --get agentrun.madekib 2>/dev/null) || { g config agentrun.madekib "$kib" || exit 10; madekib=$kib; }
printf '%s %s %s %s %s\\n' "$made" "$branch" "$kib" "$packs" "$madekib"
`;

/** Repository `repo`'s mirror made or fetched in `workspace`, a Workspace rooted at its mirrorKey on the workspace's
 *  disk. Never throws for a mirror that could not be kept (a stop's abort aside). */
export async function keepRepoMirror(options: Omit<AgentRepoOptions, "repo"> & { readonly repo: string }): Promise<MirrorKept> {
  const { workspace, repo } = options;
  if (mirrorKey(repo) === undefined) return { ok: false, why: `${JSON.stringify(repo)} is no GitHub repository as owner/name` };
  if (!options.mint) return { ok: false, why: "this server has no GitHub App, so no mirror is kept" };
  const got = await tokenFor(options.mint, repo, { contents: "read" });
  if (!got.token) return { ok: false, why: got.why };
  options.hold?.(got.secrets);
  const web = (options.web ?? GITHUB_WEB).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? CHECKOUT_MS;
  let result: Awaited<ReturnType<Workspace["exec"]>>;
  try {
    result = await workspace.exec(["sh", "-c", MIRROR_SCRIPT, "sh", `${web}/${repo}.git`, `${web}/`], { env: checkoutEnv(), stdin: Buffer.from(`${got.header}\n`, "utf8"), secretStdin: true, timeoutMs, ...(options.signal ? { signal: options.signal } : {}) });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return { ok: false, why: `the mirror's fetch could not run: ${tail(String((error as Error)?.message ?? error), got.secrets)}` };
  } finally {
    // The fetch is the token's one use. A runner killed mid-fetch leaves it to expire within its hour.
    if (options.revoke) await options.revoke(got.token).catch(() => {});
  }
  const out = Buffer.from(result.stdout).toString("utf8").trim();
  // Cut wherever it was: a fetch cut short updates no ref (the next keep removes its half-written pack), while one cut in
  // its repack has updated them already. Either way no object is lost.
  if (result.timedOut) return { ok: false, why: `the keep took more than ${Math.round(timeoutMs / 1000)} s and was cut: the mirror may be fetched in part or not at all, and the next pane's keep goes on from there` };
  if (result.code !== 0) {
    const step = result.code === 10 ? "its folder or config could not be written" : result.code === 11 ? `${web}/${repo} could not be fetched` : result.code === 12 ? "its HEAD could not be set" : result.code === 13 ? `${web}/${repo} named no default branch` : result.code === 14 ? `${mirrorKey(repo)} holds ${out.replace(/^foreign /, "")}, which is no mirror of the server's, so it was left as it is` : `git ended with ${result.code ?? result.signal}`;
    const said = tail(result.stderr, got.secrets);
    return { ok: false, why: said && result.code !== 14 ? `${step}: ${said}` : step };
  }
  const [what = "", branch = "", kib = "", packs = "", madeKib = ""] = out.split(/\s+/);
  return { ok: true, made: what === "made", branch, kib: Number(kib), packs: Number(packs), madeKib: Number(madeKib) };
}

// ---- generations -------------------------------------------------------------------------------------------------------
//
// A mirror only grows, and a pane's clone borrows from it (agent-repo.ts: alternates at /ws/<key>/objects), so no object
// of it can ever be removed. The bound is a fresh mirror instead: generation 0 at mirrorKey, generation k at
// <mirrorKey>@k ("@" is in no GitHub name, so no repository's mirror is another's generation). A keep keeps the newest;
// once that is past MIRROR_GROWTH times its size when made (agentrun.madekib in its config), the same keep makes the
// next one, which new clones borrow from as soon as it is whole. An older generation is removed only when it is at least
// two behind the newest whole one (a clone that started before the new one was whole may still be borrowing from the
// one before) and no workspace on the disk names it in its alternates; a pane that borrows from it keeps working.

/** How many times its size when made a mirror may grow before a keep makes the next generation. */
export const MIRROR_GROWTH = 2;

/** Generation `gen` of repository `repo`'s mirror, as a key from the disk's root. */
export const generationKey = (repo: string, gen: number): string => `repos/${repo}.git${gen === 0 ? "" : `@${gen}`}`;

/** What keepMirrors did: the generation this keep fetched (a clone borrows from it; none when the keep failed), and what it
 *  did, in words. */
export type MirrorsKept = { readonly current?: string; readonly said: readonly string[] };

/** The mirror's generations kept, made or removed (above), on the disk whose folders `open` opens as Workspaces (a key from
 *  its root). Never throws (a stop's abort aside). */
export async function keepMirrors(options: Omit<AgentRepoOptions, "repo" | "workspace"> & { readonly repo: string; readonly open: (key: string) => Workspace }): Promise<MirrorsKept> {
  const { repo, open } = options;
  const said: string[] = [];
  if (mirrorKey(repo) === undefined) return { said: [`no mirror: ${JSON.stringify(repo)} is no GitHub repository as owner/name`] };
  const [owner = "", name = ""] = repo.split("/");
  const folder = open(`repos/${owner}`);
  const listed = await folder.list("").catch(() => []);
  const gens = listed.flatMap((entry) => {
    const found = entry.kind === "dir" ? new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.git(?:@([1-9][0-9]{0,5}))?$`).exec(entry.name) : null;
    return found ? [Number(found[1] ?? 0)] : [];
  }).sort((a, b) => a - b);
  const keep = async (gen: number): Promise<MirrorKept> => {
    const kept = await keepRepoMirror({ ...options, workspace: open(generationKey(repo, gen)) });
    said.push(kept.ok ? `${kept.made ? "made" : "fetched"} ${generationKey(repo, gen)} (${kept.branch}, ${kept.kib} KiB in ${kept.packs} packs, ${kept.madeKib} KiB when made)` : `${generationKey(repo, gen)} not kept: ${kept.why}`);
    return kept;
  };
  const newest = gens.at(-1) ?? 0;
  const kept = await keep(newest);
  let current: number | undefined = kept.ok ? newest : undefined;
  if (kept.ok && kept.kib > MIRROR_GROWTH * kept.madeKib) {
    const next = await keep(newest + 1);
    if (next.ok) current = newest + 1;
  }
  // A keep that failed falls back to no older generation: the run borrows only a mirror its own fetch reached just now.
  // A run with no token, or one whose token can't read the repository, fails here, and an older generation another
  // run's token fetched must not hand it the repository's objects. So nothing is borrowed, as with one generation, and
  // the clone goes to GitHub with whatever access the run has.
  if (current !== undefined) {
    const old = gens.filter((gen) => gen < current! - 1);
    if (old.length > 0) {
      const named = await borrowersOf(open);
      for (const gen of old) {
        const key = generationKey(repo, gen);
        if (named === undefined || named.has(key)) { said.push(`${key} kept: a workspace borrows from it`); continue; }
        await folder.remove(key.slice(`repos/${owner}/`.length), { recursive: true, force: true }).then(() => said.push(`removed ${key}: no workspace borrows from it`), (error: unknown) => said.push(`${key} not removed: ${(error as Error)?.message ?? error}`));
      }
    }
  }
  return { ...(current === undefined ? {} : { current: generationKey(repo, current) }), said };
}

/** Every mirror (a key from the disk's root) a workspace on the disk borrows from: each agent's workspace's, and each named
 *  pane's folder's (wt/<agent>/<name>, pane-folders.ts), .git/objects/info/alternates, its /ws/<key>/objects lines.
 *  Undefined when one could not be read: then nothing is removed. */
async function borrowersOf(open: (key: string) => Workspace): Promise<Set<string> | undefined> {
  const named = new Set<string>();
  const listOf = async (folder: Workspace, dir: string, absent: boolean) => folder.list(dir).catch((error: unknown) => (absent && isWorkspaceError(error, "NOT_FOUND") ? [] : undefined));
  const borrowed = async (folder: Workspace, checkout: string): Promise<boolean> => {
    const text = await folder.read(`${checkout}/.git/objects/info/alternates`).then((bytes) => Buffer.from(bytes).toString("utf8"), (error: unknown) => (isWorkspaceError(error, "NOT_FOUND") ? "" : undefined));
    if (text === undefined) return false;
    for (const line of text.split("\n")) {
      const found = new RegExp(`^${WORKSPACE_VIEW}/(repos/.+)/objects$`).exec(line.trim());
      if (found) named.add(found[1]!);
    }
    return true;
  };
  const agents = open("agents");
  const listed = await listOf(agents, "", false);
  if (listed === undefined) return undefined;
  for (const entry of listed) if (entry.kind === "dir" && !(await borrowed(agents, `${entry.name}/workspace`))) return undefined;
  // A layout from before wt/ was made has none.
  const panes = open("wt");
  const dirs = await listOf(panes, "", true);
  if (dirs === undefined) return undefined;
  for (const dir of dirs) {
    if (dir.kind !== "dir") continue;
    const names = await listOf(panes, dir.name, true);
    if (names === undefined) return undefined;
    for (const name of names) if (name.kind === "dir" && !(await borrowed(panes, `${dir.name}/${name.name}`))) return undefined;
  }
  return named;
}
