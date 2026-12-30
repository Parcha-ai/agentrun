// The list of hosts a run's browser is held to, as its launch keeps it (`browser_only`: run-launch.ts). What holds the
// browser to it is listed-browser.ts; this file reads the list alone, so reading a launch loads no browser.

/** A list longer than this is no list a browser takes (the provider's own bound). */
const MAX_HOSTS = 64;

/** A launch's `browser_only` read back: undefined for none; null for one that can't be read, which makes the launch
 *  unreadable, since a list read as none would open a browser to everything. Each name is judged by the provider, before
 *  it makes anything. */
export function readBrowserOnly(stored: unknown): readonly string[] | undefined | null {
  if (stored === undefined) return undefined;
  if (!Array.isArray(stored) || stored.length === 0 || stored.length > MAX_HOSTS || !stored.every((host) => typeof host === "string" && host !== "")) return null;
  return stored as string[];
}
