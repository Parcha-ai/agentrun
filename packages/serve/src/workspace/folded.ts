// A path's names as a filesystem that folds them resolves them, for every reader of the run's .agents/: the run's
// Workspace (paths.ts underAgents, revision-skills.ts inRunSkills) and LocalWorkspace's grep worker, which skips a
// folder by this rule as it walks. No imports, so the worker starts with nothing else to load.

/** A path segment as a filesystem that folds case or Unicode compatibility forms, or drops trailing dots and spaces,
 *  would resolve it: ".AGENTS." and ".agents" are one name. */
export const foldedName = (segment: string): string => segment.normalize("NFKC").toUpperCase().toLowerCase().replace(/[. ]+$/, "");

/** `segments`' rest below the folder whose segments are `dir`, when their first ones fold (foldedName) to dir's: []
 *  for that folder itself; undefined for a path not under it. */
export function foldedBelow(segments: readonly string[], dir: readonly string[]): string[] | undefined {
  if (segments.length < dir.length || dir.some((name, n) => foldedName(segments[n]!) !== foldedName(name))) return undefined;
  return segments.slice(dir.length);
}
