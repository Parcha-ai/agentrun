// The listed browser image's recipe: every file it is made of, from the package's root, and their hash, the first 12 hex
// of their sha256, which names what is built from them (Dockerfile). The programs are the package's compiled ones, so a
// changed program is a new image too. This file imports nothing built, so the list can be read in a clean checkout.
//
//	node browser/recipe.mjs          the hash
//	node browser/recipe.mjs files    the files, a line each
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** main.js and gate.js, and everything they import, in dist/. */
export const PROGRAMS = [
	"browser-egress.js",
	"child-env.js",
	"chrome.js",
	"descriptors/env-names.js",
	"docker/egress-proxy.js",
	"docker/egress-table.js",
	"entry.js",
	"listed-browser/config.js",
	"listed-browser/devtools-relay.js",
	"listed-browser/gate.js",
	"listed-browser/main.js",
	"result.js",
];
export const RECIPE = ["browser/Dockerfile", "browser/install.sh", ...PROGRAMS.map((name) => `dist/${name}`)];

const PACKAGE = dirname(dirname(fileURLToPath(import.meta.url)));

/** The recipe's hash, its files read from the package at `root`: 12 hex. */
export function browserRecipeHash(root = PACKAGE) {
	const hash = createHash("sha256");
	for (const name of RECIPE) hash.update(readFileSync(join(root, name)));
	return hash.digest("hex").slice(0, 12);
}

if (import.meta.main) console.log(process.argv[2] === "files" ? RECIPE.join("\n") : browserRecipeHash());
