import { readFileSync } from "node:fs";

/** An RSS feed of about `mib` MiB, of ordinary items. */
export function largeFeed(mib) {
  const item = (n) => `<item><guid>post-${n}</guid><title>Post ${n}</title><description>${"What the post says. ".repeat(100)}</description></item>`;
  const items = Array.from({ length: Math.ceil((mib * 1024 * 1024) / item(0).length) }, (_, n) => item(n));
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Posts</title>${items.join("")}</channel></rss>`;
}

/** The worker processes under `parent` now: each one's pid and command line. */
export function workersOf(parent = process.pid) {
  const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
  return read(`/proc/${parent}/task/${parent}/children`).split(" ").filter(Boolean).map((pid) => ({ pid: Number(pid), args: read(`/proc/${pid}/cmdline`).split("\0").join(" ").trim() })).filter(({ args }) => args.includes("-worker.js"));
}

/** The names in `pid`'s environment. */
export const envNamesOf = (pid) => readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((entry) => entry.split("=")[0]);
