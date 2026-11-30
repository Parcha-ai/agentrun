/** A held claim's public installation contains vendor code alone, never owner records or sign-in state. */
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, realpath, rename } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { archivePlatform } from "./harness-archive.js";
import { removeLeftover, writable } from "./harness-install.js";
import { installHolds, loadRecipe, releaseFor, resolveRecipe, type RecipeInstall } from "./harness-recipe.js";
import { canonical } from "./store/agent-body.js";

/** Set by the trusted runner for one delegated child; startup drops an operator's value. */
export const NATIVE_HARNESS_INSTALL_ENV = "AGENTRUN_NATIVE_HARNESS_INSTALL";
export interface PublicRecipeInstall {
  readonly version: 1;
  readonly runtime: "antigravity";
  readonly recipe_sha256: string;
  readonly tree_sha256: string;
  readonly platform: string;
  readonly directory: string;
}
const SHA256 = /^[a-f0-9]{64}$/;
const FIELDS = ["version", "runtime", "recipe_sha256", "tree_sha256", "platform", "directory"];
const refused = (): Error => new Error("The delegated public harness installation is invalid or changed.");

/** Only the packaged recipe is executable through this carrier. The descriptor never chooses a recipe file. */
export function publicRecipeInstallOf(value: unknown): PublicRecipeInstall {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw refused();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== FIELDS.length || Object.keys(row).some((key) => !FIELDS.includes(key))
    || row.version !== 1 || row.runtime !== "antigravity"
    || typeof row.recipe_sha256 !== "string" || !SHA256.test(row.recipe_sha256)
    || typeof row.tree_sha256 !== "string" || !SHA256.test(row.tree_sha256)
    || typeof row.platform !== "string" || row.platform !== archivePlatform()
    || typeof row.directory !== "string" || !isAbsolute(row.directory) || resolve(row.directory) !== row.directory
    || /[\x00-\x1f\x7f]/.test(row.directory)) throw refused();
  const loaded = loadRecipe(resolveRecipe("antigravity").file);
  if (row.recipe_sha256 !== loaded.sha256 || !releaseFor(loaded.recipe, row.platform)) throw refused();
  return Object.freeze({ version: 1, runtime: "antigravity", recipe_sha256: row.recipe_sha256,
    tree_sha256: row.tree_sha256, platform: row.platform, directory: row.directory });
}

/** The child reads the packaged recipe and public tree only. No private first-seen/check note is consulted. */
export function publicRecipeDefinition(given: PublicRecipeInstall): { loaded: ReturnType<typeof loadRecipe>; install: RecipeInstall } {
  const descriptor = publicRecipeInstallOf(given), loaded = loadRecipe(resolveRecipe("antigravity").file);
  const release = releaseFor(loaded.recipe, descriptor.platform)!;
  return { loaded, install: { platform: descriptor.platform, release, binary: join(descriptor.directory, release.cmd),
    dir: descriptor.directory, line: "ask the host to verify the delegated installation", tree: { sha256: descriptor.tree_sha256, by: "first-seen" } } };
}

/** A replaced directory, outward link or altered file refuses each adapter build and native process start. */
export async function verifyPublicRecipeInstall(given: PublicRecipeInstall): Promise<void> {
  const { install } = publicRecipeDefinition(given);
  const st = await lstat(install.dir).catch(() => undefined);
  if (!st?.isDirectory() || st.isSymbolicLink() || await realpath(install.dir) !== install.dir || (st.mode & 0o022) !== 0) throw refused();
  const noSharedWrites = async (path: string): Promise<void> => {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) return;
    if ((entry.mode & 0o022) !== 0 || (!entry.isDirectory() && !entry.isFile())) throw refused();
    if (entry.isDirectory()) for (const name of await readdir(path)) await noSharedWrites(join(path, name));
  };
  await noSharedWrites(install.dir);
  const off = await installHolds(install, { fresh: true });
  if (off) throw new Error(`${off.code}: The delegated public harness installation changed.`);
}

/** Parent directories are host-owned and non-writable by run users; existing links are never followed. */
async function publicParent(path: string): Promise<void> {
  await mkdir(path, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o022) !== 0
    || (process.getuid && st.uid !== process.getuid()) || await realpath(path) !== path) throw refused();
  await chmod(path, 0o755);
}

/** Copies only an already authenticated installation. The caller checks its passing verification and live grant.
 *  The immutable public copy has no .checked, .first-seen, key or sign-in siblings. Concurrent creators publish the
 *  same tuple atomically; none replaces an existing tree, including a corrupt one. */
export async function materializeKeyOnlyRecipeInstall(data: string, source: { readonly loaded: ReturnType<typeof loadRecipe>; readonly install: RecipeInstall }, signal?: AbortSignal): Promise<PublicRecipeInstall> {
  signal?.throwIfAborted();
  const loaded = loadRecipe(resolveRecipe("antigravity").file);
  const { install } = source;
  const release = releaseFor(loaded.recipe, install.platform);
  if (source.loaded.sha256 !== loaded.sha256 || install.platform !== archivePlatform() || !release
    || canonical(install.release) !== canonical(release) || install.binary !== join(install.dir, release.cmd)
    || !SHA256.test(install.tree.sha256) || await installHolds(install, { fresh: true })) throw refused();
  const root = join(await realpath(data), "harness-public");
  await publicParent(root);
  const parent = join(root, `${loaded.sha256}-${install.platform}`);
  await publicParent(parent);
  const directory = join(parent, install.tree.sha256);
  const descriptor = publicRecipeInstallOf({ version: 1, runtime: "antigravity", recipe_sha256: loaded.sha256,
    tree_sha256: install.tree.sha256, platform: install.platform, directory });
  const existing = await lstat(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (existing) {
    await verifyPublicRecipeInstall(descriptor);
    signal?.throwIfAborted();
    return descriptor;
  }
  const temporary = await mkdtemp(join(parent, ".install-"));
  const staging = join(temporary, "tree");
  try {
    // Preserve link text so the same tree commitment holds; outward links are refused before and after the copy.
    await cp(install.dir, staging, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true,
      filter: () => { signal?.throwIfAborted(); return true; } });
    const staged = { ...descriptor, directory: staging };
    await verifyPublicRecipeInstall(staged);
    await writable(staging, false);
    await verifyPublicRecipeInstall(staged);
    signal?.throwIfAborted();
    // Moving a directory between parents updates its own parent entry. Owner write is required on some filesystems;
    // run users still have read/traverse only, and the published root is immediately made read-only again.
    await chmod(staging, 0o755);
    try { await rename(staging, directory); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    await verifyPublicRecipeInstall(descriptor);
    await chmod(directory, 0o555);
    signal?.throwIfAborted();
    return descriptor;
  } finally {
    await removeLeftover(temporary);
  }
}
