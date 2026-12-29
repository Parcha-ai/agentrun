// The stand-in's phoned.jar: bytes that name the version of the package the path is in, which its phoned then reports.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function jarVersion(path) {
  for (let at = dirname(path); at !== dirname(at); at = dirname(at)) {
    const file = join(at, "package.json");
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")).version;
  }
  throw new Error(`no package.json above ${path}`);
}
export const jarBytes = (path) => Buffer.from(`phoned stand-in ${jarVersion(path)}\n`);
