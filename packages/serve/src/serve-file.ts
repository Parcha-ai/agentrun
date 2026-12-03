// The files this package ships, each named by its path from the package root: "package.json", "dist/cut-worker.js",
// "templates/", "harnesses/codex/package-lock.json". A module reaches a file beside it through here, never through its own
// import.meta.url, so where a module sits inside dist/ never decides what a path means. This module is dist/serve-file.js,
// one level below the root.
import { fileURLToPath } from "node:url";

const ROOT = new URL("../", import.meta.url);

/** The file URL of `path`, a path from this package's root with no leading slash and no `..`. */
export function serveFile(path: string): URL {
  if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`serveFile takes a path from the package root, not ${path}`);
  return new URL(path, ROOT);
}

/** `serveFile(path)` as a file system path. */
export const servePath = (path: string): string => fileURLToPath(serveFile(path));
