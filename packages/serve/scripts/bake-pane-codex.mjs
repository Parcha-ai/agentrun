// The pinned Codex a Codex pane runs (runner/codex-attach.ts ATTACH_CODEX_VERSION), laid where an image carries it ahead of
// time (BAKED_CODEX, or the folder given) by the pane's own script (boxCodexScript): npm pack of this machine's platform
// package, checked against the pinned integrity before it is unpacked. A pane on a server from this image then fetches
// no Codex: the script finds the baked copy first. Run after the build (it reads serve's dist).
//   node packages/serve/scripts/bake-pane-codex.mjs [FOLDER]
import { execFileSync } from "node:child_process";
import { ATTACH_CODEX_INTEGRITY, ATTACH_CODEX_VERSION, BAKED_CODEX, boxCodexScript } from "../dist/runner/codex-attach.js";

const root = process.argv[2] ?? BAKED_CODEX;
const quoted = JSON.stringify(root);
// The baked path is looked at first, so a root other than BAKED_CODEX names itself as the baked one too.
const binary = execFileSync("bash", ["-c", boxCodexScript(ATTACH_CODEX_VERSION, ATTACH_CODEX_INTEGRITY, quoted, quoted)], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
if (!version.includes(ATTACH_CODEX_VERSION)) throw new Error(`bake-pane-codex: ${binary} says ${version}, not ${ATTACH_CODEX_VERSION}`);
console.log(`bake-pane-codex: ${version} at ${binary}`);
