// The files this package ships, each named by its path from the package root: "package.json", "dist/cut-worker.js",
// "templates/", "harnesses/codex/package-lock.json". A module reaches a file beside it through here, never through its own
// import.meta.url, so where a module sits inside dist/ never decides what a path means. Where this code itself sits is not
// fixed either: tsc leaves it at dist/serve-file.js, and the packed bundle (scripts/pack-stage.mjs) puts it in whichever
// file of dist/ imports it. So the root is the nearest folder above it whose package.json is this package's.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NAME = "@parcha/agentrun-serve";

function packageRoot(from: URL): URL {
  for (let folder = new URL("./", from); ; ) {
    try {
      if (JSON.parse(readFileSync(new URL("package.json", folder), "utf8")).name === NAME) return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    const up = new URL("../", folder);
    if (up.href === folder.href) throw new Error(`serveFile: no ${NAME} package.json above ${fileURLToPath(from)}`);
    folder = up;
  }
}

const ROOT = packageRoot(new URL(import.meta.url));

/** The file URL of `path`, a path from this package's root with no leading slash and no `..`. */
export function serveFile(path: string): URL {
  if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`serveFile takes a path from the package root, not ${path}`);
  return new URL(path, ROOT);
}

/** `serveFile(path)` as a file system path. */
export const servePath = (path: string): string => fileURLToPath(serveFile(path));
