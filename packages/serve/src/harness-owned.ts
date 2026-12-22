// A harness its owner installs from a pinned archive (`agentrun harness install <id>`, harness-archive.ts): Goose,
// Cursor, agy and Grok Build (whose binary lays its own runtime: `laid`), from the ACP package's pins. One shape for
// each: where it is installed, the command that installs it, why it is not listed or cannot run, and its install.
// Nothing here downloads: a run, a save and the start's probe only look at what is installed, and say the command where
// it is not. An image's build may bake one pinned by its binary (bake, from scripts/bake-harnesses.mjs); a server whose
// image holds that install uses it alone, never its data's.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { type AcpPackage, type AcpPin, acpPackage } from "./acp-package.js";
import { type ArchiveInstallOptions, installArchive } from "./harness-archive.js";
import { archiveBakeAt, archiveBakeChanged, archiveBakeLook, type BakedSeen, bakedDirOf, installDirOf, sealArchiveBake, shellWord } from "./harness-install.js";
import { DATA_ENV, defaultData } from "./server-fs.js";

/** Why an owner-installed harness does not run here: a code (HARNESS_NOT_INSTALLED, ACP_BINARY_MISMATCH,
 *  ACP_BINARY_UNPINNED, ...) and words that start with it and end with what to do. */
export type OwnerMissing = { readonly code: string; readonly message: string };

/** The agentrun command's own data directory, where `npx @parcha/agentrun` keeps its server's store (~/.agentrun: not the
 *  server's own default, defaultData), and so where `agentrun harness install` installs with no --data. */
export const commandData = (env: NodeJS.ProcessEnv): string => join(env.HOME || homedir(), ".agentrun");

/** What an owner-installed harness is, from the ACP package: its pin, the command that installs it and the code a
 *  missing install is refused by. `tree`: its release is pinned by the digest of every file it unpacks to, its launcher
 *  among them (Cursor's), not by its binary alone (Goose's). */
export interface OwnerInstalledSpec {
  readonly id: string;
  readonly label: string;
  readonly pin: (acp: AcpPackage) => AcpPin;
  readonly installLine: (acp: AcpPackage) => string;
  readonly notInstalled: (acp: AcpPackage) => string;
  readonly tree?: boolean;
  /** A release laid by a step of its own from its downloaded binary, never unpacked (Grok Build's, which unpacks the
   *  runtime it carries), for `platform`; none where it has no such step there. */
  readonly laid?: (acp: AcpPackage, platform: string) => OwnedLaying | undefined;
}

/** How an owner-installed release is laid from its download (OwnerInstalledSpec.laid): the step (ArchiveHarness.lay), the
 *  digest of what it lays beside the binary (pinned as its release's treeSha256), the check of that at each run, and the
 *  programs it holds, which an image's seal leaves readable (sealArchiveBake's `readable`). */
export type OwnedLaying = { lay(download: string, into: string): Promise<void>; tree(root: string): Promise<string>; check(root: string): Promise<void>; readonly programs: readonly string[] };

/** An owner-installed harness on this server. */
export interface OwnerInstalled {
  readonly id: string;
  readonly label: string;
  /** What the install's last step checks, as the installer says it. */
  readonly verified: string;
  /** Its folder in `data`. */
  dirOf(data: string): string;
  /** The command that installs it into `data`: naming it with --data unless it is the agentrun command's own. */
  installLine(acp: AcpPackage, data: string, env?: NodeJS.ProcessEnv): string;
  /** Why it is not listed here (HarnessEntry.hidden): not installed, or its binary not the pinned one, in words that end
   *  with what to do, restarting AgentRun included (its harnesses are read at its start). Undefined once it is. The
   *  binary's sha256 is kept once per file identity (the package's check), so only the first look reads it; a tree is
   *  checked off the event loop, by `missing` at each run and the start's probe. */
  hidden(env: NodeJS.ProcessEnv): string | undefined;
  /** Why it cannot run here, its binary (or every file of its tree) checked off the event loop; else its binary, with the
   *  binary's pinned sha256. */
  missing(env: NodeJS.ProcessEnv): Promise<{ missing: OwnerMissing } | { binary: string; sha256: string }>;
  /** Installs its pinned release into `data` (agentrun-serve install-harness <id>). */
  install(data: string, options?: ArchiveInstallOptions, env?: NodeJS.ProcessEnv): Promise<{ version: string } & Awaited<ReturnType<typeof installArchive>>>;
  /** Lays its pinned release into an image's root `root` at the image's build (scripts/bake-harnesses.mjs), at
   *  `<root>/<id>@<version>-<platform>`, by the same checked download and unpack as install, then seals it
   *  (sealArchiveBake): its binary root's and exec-only, its archive's sha256 in the seal. A release pinned by its tree
   *  is refused: only one pinned by its binary is baked. */
  bake(root: string, options?: ArchiveInstallOptions): Promise<{ version: string; platform: string; at: string }>;
  /** What the image's install of it finds under `env` (the image's root, as a server finds it): none, the folder when it
   *  holds (its seal, its files and its binary's pin), or why not. The image's build reads its bake back by it. */
  bakedLook(env: NodeJS.ProcessEnv): Promise<{ at: string } | { why: string } | undefined>;
  /** A runner's look at the image's install of it for a claim (harness-install.ts archiveBakeLook; runner/harness-look.ts):
   *  none where the image holds none at the pin, the folder with every entry's stat line where it holds, or why not. Its
   *  run's process, where it can't see owners, holds the install to it (heldOwnedLook) in place of its own look. */
  ownedLook(env: NodeJS.ProcessEnv): Promise<BakedSeen | { why: string } | undefined>;
  /** The folder's name an image's bake of it lays for this host's platform (`<id>@<version>-<platform>`), the root's
   *  only other entry its seal beside it; none where it bakes none (no package, no platform, no release for it, or a
   *  release pinned by its tree). */
  bakedName(): string | undefined;
  /** Why an image's build for this host's platform lays none of it, its pin holding no release there that is baked;
   *  undefined where one is. scripts/bake-harnesses.mjs says it and goes on. */
  unbaked(): string | undefined;
}

/** The data directory `env` names (the server's own, else the default one). */
const dataOf = (env: NodeJS.ProcessEnv): string => env[DATA_ENV] || defaultData(env);

/** `spec`'s harness on this server. */
export function ownerInstalled(spec: OwnerInstalledSpec): OwnerInstalled {
  const { id, label, tree = false } = spec;
  const dirOf = (data: string): string => installDirOf(data, id);
  const installLine = (acp: AcpPackage, data: string, env: NodeJS.ProcessEnv = process.env): string =>
    resolve(data) === commandData(env) ? spec.installLine(acp) : `${spec.installLine(acp)} --data ${shellWord(data)}`;

  type Found = { acp: AcpPackage; binary: string; root: string; sha256: string; treeSha256?: string; baked: boolean; refused(error: unknown): OwnerMissing };
  /** Why the image's install of it for `platform` can't run, as the server says it: no path, no command (no install by
   *  hand is used where the image holds one). */
  /** Why the image's binary was refused, by the check's code alone: the check's own words name the binary's path. An
   *  exec-only binary is checked unread only under the root the image's build names in its root file (BAKED_ROOT_FILE);
   *  under a root named by AGENTRUN_BAKED_HARNESSES alone, this server's user can't read it, so it is refused. */
  const bakedBinaryWhy = (code: unknown): string =>
    code === "ACP_BINARY_MISMATCH" ? "its binary does not match the pin"
      : code === "ACP_BINARY_UNREADABLE" ? "its binary can't be read, and only an install under the root the image's root file names is checked unread"
        : "its binary can't be checked";
  const bakeRefused = (code: string, version: string, platform: string, why: string): OwnerMissing => ({ code, message: `${code}: ${label} ${version} can't run here: its image's install of it for ${platform} can't be used (${why})` });
  /** What is known of it in `env`'s data before its files are read: why it is missing, or its binary, its folder and the
   *  digests they must have, with how a refused check is said. */
  const lookup = (env: NodeJS.ProcessEnv): { missing: OwnerMissing } | Found => {
    const acp = acpPackage();
    // No package, so no code of its own: the server's own for a harness that is not installed.
    if (!acp) return { missing: { code: "HARNESS_NOT_INSTALLED", message: `HARNESS_NOT_INSTALLED: ${label}'s adapter (@parcha/agentrun-harness-acp) is not installed beside this server` } };
    const data = dataOf(env);
    const root = dirOf(data);
    const line = installLine(acp, data, env);
    const { version } = spec.pin(acp);
    const notInstalled = spec.notInstalled(acp);
    const platform = acp.acpPlatform();
    const release = acp.pinnedRelease(spec.pin(acp), platform, tree);
    // Where it does run, as its pin says: a server on one of those runs it.
    const on = Object.keys(spec.pin(acp).archives).filter((each) => acp.pinnedRelease(spec.pin(acp), each, tree));
    if (!release) return { missing: { code: "ACP_BINARY_UNPINNED", message: `ACP_BINARY_UNPINNED: ${label} ${version} has no release pinned for ${platform ?? `${process.platform}-${process.arch}`}, so it does not run here${on.length ? `; it runs on ${on.join(", ")}` : ""}` } };
    // The image's own install at the pin, where it holds one, is the only one: the data's is never looked at.
    const baked = platform && !tree ? archiveBakeAt(env, id, version, platform, release.sha256) : undefined;
    if (baked && "why" in baked) return { missing: bakeRefused(notInstalled, version, platform!, baked.why) };
    if (baked) {
      const binary = join(baked.at, release.cmd);
      return {
        acp, binary, root: baked.at, sha256: release.binarySha256, baked: true,
        refused: (error) => {
          const code = (error as { code?: unknown } | null)?.code;
          return bakeRefused(typeof code === "string" ? code : notInstalled, version, platform!, bakedBinaryWhy(code));
        },
      };
    }
    const binary = join(root, release.cmd);
    if (!existsSync(binary)) return { missing: { code: notInstalled, message: `${notInstalled}: ${label} ${version} is not installed in ${root}. Install it with: ${line}` } };
    return {
      acp, binary, root, sha256: release.binarySha256, ...(tree && release.treeSha256 ? { treeSha256: release.treeSha256 } : {}), baked: false,
      refused: (error) => {
        const code = (error as { code?: unknown } | null)?.code;
        return { code: typeof code === "string" ? code : notInstalled, message: `${(error as Error).message}. Install ${label} ${version} again with: ${line}` };
      },
    };
  };

  const missing = async (env: NodeJS.ProcessEnv): Promise<{ missing: OwnerMissing } | { binary: string; sha256: string }> => {
    const found = lookup(env);
    if ("missing" in found) return found;
    try {
      // The image's install: its files as its seal names them, each read (its exec-only binary by its seal, unread).
      const changed = found.baked ? await archiveBakeChanged(found.root) : undefined;
      if (changed) return { missing: bakeRefused(spec.notInstalled(found.acp), spec.pin(found.acp).version, found.acp.acpPlatform()!, changed) };
      // A tree's digest covers its launcher: its own check is the binary's alone.
      if (found.treeSha256) await found.acp.verifyPinnedTree(found.root, found.treeSha256);
      else await found.acp.verifyPinnedBinaryAsync(found.binary, found.sha256);
      // What its own step laid beside the binary (Grok Build's runtime), as its adapter checks it before each start.
      await spec.laid?.(found.acp, found.acp.acpPlatform()!)?.check(found.root);
    } catch (error) {
      return { missing: found.refused(error) };
    }
    return { binary: found.binary, sha256: found.sha256 };
  };

  return {
    id, label, dirOf, installLine, missing,
    verified: spec.laid ? "the binary's sha256 and the digest of what it laid match the pin" : tree ? "its launcher's sha256 and every file's tree digest match the pin" : "the binary's sha256 matches the pin",
    hidden: (env) => {
      const found = lookup(env);
      let missing: OwnerMissing | undefined;
      if ("missing" in found) missing = found.missing;
      else {
        try {
          found.acp.verifyPinnedBinary(found.binary, found.sha256);
        } catch (error) {
          missing = found.refused(error);
        }
      }
      return missing && `${missing.message}; then restart AgentRun.`;
    },
    install: async (data, options = {}, env = process.env) => {
      const acp = acpPackage();
      if (!acp) throw new Error(`${label}'s adapter (@parcha/agentrun-harness-acp) is not installed beside this server, so it has no pin to install from`);
      const { version, archives } = spec.pin(acp);
      const platform = options.platform ?? acp.acpPlatform();
      const laying = platform ? spec.laid?.(acp, platform) : undefined;
      return { version, ...(await installArchive({ id, label, retry: installLine(acp, data, env), pin: { version, archives }, ...(laying ? { tree: laying.tree, lay: laying.lay } : tree ? { tree: (root: string) => acp.treeDigest(root) } : {}) }, dirOf(data), { ...(platform ? { platform } : {}), ...options })) };
    },
    bake: async (root, options = {}) => {
      const acp = acpPackage();
      if (!acp) throw new Error(`${label}'s adapter (@parcha/agentrun-harness-acp) is not installed beside this build, so it has no pin to bake from`);
      const { version, archives } = spec.pin(acp);
      const platform = options.platform ?? acp.acpPlatform();
      if (tree) throw new Error(`${label} ${version} is pinned by its tree; an image bakes only a release pinned by its binary`);
      const release = platform ? acp.pinnedRelease(spec.pin(acp), platform) : undefined;
      if (!platform || !release) throw new Error(`${label} ${version} has no release pinned by its binary for ${platform ?? `${process.platform}-${process.arch}`}, so it is not baked`);
      const at = bakedDirOf(root, id, { version, platform });
      const laying = spec.laid?.(acp, platform);
      await installArchive({ id, label, retry: `node scripts/bake-harnesses.mjs ${shellWord(root)} ${id}`, pin: { version, archives }, ...(laying ? { tree: laying.tree, lay: laying.lay } : {}) }, at, { ...options, platform });
      // Its one program, by its path inside the install: the pin's command. A laid release's programs stay readable.
      await sealArchiveBake(id, at, laying ? [] : [posix.normalize(release.cmd.split("\\").join("/"))], release.sha256, laying?.programs);
      return { version, platform, at };
    },
    unbaked: () => {
      const acp = acpPackage();
      const platform = acp?.acpPlatform();
      if (!acp || (platform && !tree && acp.pinnedRelease(spec.pin(acp), platform))) return undefined;
      return `${label} ${spec.pin(acp).version} has no release pinned by its binary for ${platform ?? `${process.platform}-${process.arch}`}`;
    },
    bakedName: () => {
      const acp = acpPackage();
      const platform = acp?.acpPlatform();
      if (!acp || !platform || tree || !acp.pinnedRelease(spec.pin(acp), platform)) return undefined;
      return posix.basename(bakedDirOf("/", id, { version: spec.pin(acp).version, platform }));
    },
    ownedLook: async (env) => {
      const acp = acpPackage();
      const platform = acp?.acpPlatform();
      const release = acp && platform && !tree ? acp.pinnedRelease(spec.pin(acp), platform) : undefined;
      return acp && platform && release ? archiveBakeLook(env, id, spec.pin(acp).version, platform, release.sha256) : undefined;
    },
    bakedLook: async (env) => {
      const acp = acpPackage();
      const platform = acp?.acpPlatform();
      const release = acp && platform && !tree ? acp.pinnedRelease(spec.pin(acp), platform) : undefined;
      const baked = acp && platform && release ? archiveBakeAt(env, id, spec.pin(acp).version, platform, release.sha256) : undefined;
      if (!baked || "why" in baked) return baked;
      const found = await missing(env);
      return "missing" in found ? { why: found.missing.message } : { at: baked.at };
    },
  };
}
