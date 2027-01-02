// A computer whose shared mount is gone, though it answers, is no computer to go on with: nothing it writes reaches the
// disk. Two looks at least `everyMs` apart that both find it gone, while the server itself reaches the disk, say so.
// Where the server can't reach the disk either, nothing is said and nothing is replaced.

/** How far apart the two looks are, at least. */
export const MOUNT_LOOK_MS = 15_000;

export function watchMount(deps: {
  /** Whether the computer's shared mount is there; undefined where that can't be told just now. */
  readonly look: () => Promise<boolean | undefined>;
  /** Whether the server itself reaches the disk. */
  readonly reaches: () => Promise<boolean>;
  readonly gone: () => Promise<void>;
  readonly everyMs?: number;
}): () => void {
  let missing = 0;
  let looking = false;
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    void (async () => {
      const there = await deps.look();
      if (there !== false || !(await deps.reaches())) {
        missing = 0;
        return;
      }
      if (++missing < 2) return;
      missing = 0; // Looked on: a replacement may lose its mount too, and a `gone` that fails is asked again.
      await deps.gone();
    })().catch(() => undefined).finally(() => void (looking = false));
  }, deps.everyMs ?? MOUNT_LOOK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
