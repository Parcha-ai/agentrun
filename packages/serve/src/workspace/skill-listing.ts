// The claim's skills where the run's computer can never write them: a folder in the claim's private folder of the run's
// scratch (<data>/scratch/<agent>/<run>/harness/<epoch>/listed-skills), on this machine, outside the run's folder and
// outside every computer's mount, laid fresh from the claim's skill texts (layOwnSkills') at every claim, its folders
// 0500 and its files 0400, and swept with the claim's private folder (cli-run-spec.ts sweepScratch; rmShut opens it for
// every removal of a folder that may hold one: a claim's, a run's scratch, an agent's). A run that reads its
// skills on demand is told these paths (skills.ts promptOf): a harness reading a file itself on this machine reads it
// here, and the run's own read answers a path here from the same texts (pi-env.ts, through agentsShut's readingSkills).
// The run's folder's .agents/skills/ is still laid exactly (revision-skills.ts): it is what the computer's shell sees.
import { chmod, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SkillTexts } from "../skills.js";
import { relativeSegments, scratchFolder } from "./paths.js";

/** The listing's folder's name in a claim's private folder. */
export const LISTED_SKILLS = "listed-skills";

/** Run `runId`'s claim `epoch`'s listing: `<data>/scratch/<agent>/<run>/harness/<epoch>/listed-skills`. */
export const listedSkillsFolder = (data: string, agentId: string, runId: string, epoch: number): string =>
  join(scratchFolder(data, agentId, runId), "harness", String(epoch), LISTED_SKILLS);

/** `folder` holding `texts` alone, each file at its path with its bytes: what was there removed first, each file made
 *  new (O_EXCL, so nothing left at its path is followed), then each folder 0500 and each file 0400. A path that would
 *  leave the folder is refused before anything is written. */
export async function layListedSkills(folder: string, texts: SkillTexts): Promise<void> {
  const files = Object.entries(texts).map(([path, text]) => [relativeSegments(path), text] as const);
  if (files.some(([segments]) => segments.length === 0)) throw new Error("a skill path names no file");
  await rmShut(folder);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const folders = new Set<string>([folder]);
  for (const [segments, text] of files) {
    let at = folder;
    for (const segment of segments.slice(0, -1)) {
      at = join(at, segment);
      if (!folders.has(at)) await mkdir(at, { mode: 0o700 });
      folders.add(at);
    }
    await writeFile(join(folder, ...segments), text, { mode: 0o400, flag: "wx" });
  }
  // The deepest first, so each is still writable while the ones in it are closed.
  for (const at of [...folders].sort((a, b) => b.length - a.length)) await chmod(at, 0o500);
}

/** `folder` and everything in it removed, a claim's listing in it (shut, above) among them: each folder of a listing
 *  (one named LISTED_SKILLS, and every folder in it) made writable again first, no link followed. Any other folder is
 *  left as it is, so one that cannot be removed fails the removal as before. */
export async function rmShut(folder: string): Promise<void> {
  const open = async (at: string, listing: boolean): Promise<void> => {
    const stat = await lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) return;
    const inListing = listing || basename(at) === LISTED_SKILLS;
    if (inListing) await chmod(at, 0o700);
    // A folder outside a listing that cannot be read is the removal's to fail on.
    const names = await readdir(at).catch((error: unknown) => (inListing ? Promise.reject(error) : []));
    for (const name of names) await open(join(at, name), inListing);
  };
  await open(folder, false);
  await rm(folder, { recursive: true, force: true });
}
