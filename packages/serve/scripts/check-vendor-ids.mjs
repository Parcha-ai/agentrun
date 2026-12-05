// Serve knows no computer vendor: the computer package's descriptors say what each provider takes (its keys and the
// option each fills, its settings, a ledger, a local host, prepareImage), and serve reads them, never a provider's id.
// This finds every string literal in serve/src that is a provider id of the computer package (its built-ins), read by
// TypeScript's parser, so a comment or a word in a longer string is never one. Three things are not:
//  - the command a child process runs (the first argument of execFile, execFileSync, spawn or spawnSync): `docker` the
//    CLI, not the provider;
//  - an id that is also a mount kind (countedIds): `archil` is Archil's sandbox provider and the run folder's Archil
//    mount kind, which serve names wherever it makes a folder, and a literal can't say which it means;
//  - the literals BASELINE counts in a file today: the old stacks a named sprint item removes (S6 is CP-4: the browser
//    tool and sign-ins on pi-browser; S7 is DEL-03: the old box stack), and named false positives. Never a
//    whole file: a file that gains one more of an id than its baseline fails, and one with fewer fails too, asking for
//    its baseline to be lowered, so the count only goes down. Any file not in it fails on its first.
// test/no-vendor-ids.test.mjs runs baselineProblems() on src/.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MOUNT_KINDS } from "@parcha/agentrun-computer";
import ts from "typescript";

/** The provider ids among `ids` the scan counts: each but one that is also a mount kind (MOUNT_KINDS), which serve names
 *  as the kind of a run's folder. */
export const countedIds = (ids) => ids.filter((id) => !MOUNT_KINDS.includes(id));

/**
 * The provider id literals each file under src/ holds today, by id, and why: the sprint item that removes them, or why
 * one is not a provider at all. Lower a count when its item removes some; never raise one.
 */
export const BASELINE = {
	// S7, DEL-03: the boxes come from the providers' descriptors; what is left is the local box's Docker probe, whose
	// offers answer as the docker box.
	"place-offers.ts": { ids: { docker: 2 }, why: "DEL-03 (S7): the local box's Docker probe, its offers answering as the docker box" },
	"server.ts": { ids: { browserbase: 2, kernel: 2 }, why: "the faux key checks' fakes, by vendor (twice each)" },
	// The browser plane's vendors are the registry's browser providers that need a key, and its default the first of
	// them (DEFAULT_BROWSER_VENDOR). `kernel` in tool-plane.ts is web_fetch's guarded fetch, not the provider, named once
	// (DIRECT_FETCH); `browserbase` is a member of the Resolution type, the plane's answers.
	"tool-plane.ts": { ids: { browserbase: 1, kernel: 1 }, why: "Resolution's browserbase member; web_fetch's guarded fetch named kernel, a false positive" },
	// S6, CP-4's follow-up: the browser tool's keys, key checks and list prices by vendor, beside the descriptors.
	"key-words.ts": { ids: { browserbase: 1, kernel: 1 }, why: "CP-4's follow-up (S6): the browser tool's keys by vendor" },
	"key-check.ts": { ids: { browserbase: 1, kernel: 1 }, why: "CP-4's follow-up (S6): the browser tool's key checks by vendor" },
	"browser-cost.ts": { ids: { browserbase: 1, kernel: 1 }, why: "CP-4's follow-up (S6): the browser tool's list prices by provider" },
	"run-reads-over-store.ts": { ids: { browserbase: 1 }, why: "CP-4's follow-up (S6): a run's browser plane, Browserbase by default" },
};

/** The calls whose first argument is a command a child process runs, not an id. */
const COMMANDS = new Set(["execFile", "execFileSync", "spawn", "spawnSync"]);

/** Whether `node` is the first argument of a call to one of COMMANDS (by name, or as a member: child.execFile). */
function isCommand(node) {
	const call = node.parent;
	if (!call || !ts.isCallExpression(call) || call.arguments[0] !== node) return false;
	const callee = call.expression;
	const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
	return name !== undefined && COMMANDS.has(name);
}

/** Every literal in `source` (the file's text, `file` its path for the report) that is one of `ids`. */
export function scan(source, file, ids) {
	const found = [];
	const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	const hit = (node, id) => {
		const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
		found.push({ file, line: line + 1, id });
	};
	const visit = (node) => {
		if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && ids.includes(node.text) && !isCommand(node)) hit(node, node.text);
		// A key of an object literal written as a bare name (`{ docker: [...] }`) names the provider as well as a string does.
		else if (ts.isIdentifier(node) && ids.includes(node.text) && node.parent && (ts.isPropertyAssignment(node.parent) || ts.isShorthandPropertyAssignment(node.parent)) && node.parent.name === node) hit(node, node.text);
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return found;
}

/** Every literal of a counted provider id (countedIds) in the .ts files under `root` (serve's src/); paths relative to
 *  `root`. */
export async function vendorIdLiterals(root, ids) {
	const counted = countedIds(ids);
	const found = [];
	const walk = async (dir) => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
				found.push(...scan(await readFile(path, "utf8"), relative(root, path).split(sep).join("/"), counted));
			}
		}
	};
	await walk(root);
	return found;
}

/**
 * How the literals found differ from `baseline` (BASELINE), one sentence each: a file or an id with more than its
 * baseline (naming each line), or with fewer (lower the baseline), or a baseline file that is gone. [] when they match.
 */
export function baselineProblems(found, baseline = BASELINE) {
	const counts = {};
	for (const { file, id } of found) ((counts[file] ??= {})[id] = (counts[file]?.[id] ?? 0) + 1);
	const problems = [];
	for (const file of new Set([...Object.keys(counts), ...Object.keys(baseline)])) {
		const have = counts[file] ?? {};
		const allowed = baseline[file]?.ids ?? {};
		for (const id of new Set([...Object.keys(have), ...Object.keys(allowed)])) {
			const n = have[id] ?? 0;
			const base = allowed[id] ?? 0;
			if (n > base) {
				const lines = found.filter((one) => one.file === file && one.id === id).map((one) => one.line).join(", ");
				problems.push(`${file} names the provider "${id}" ${n} time${n === 1 ? "" : "s"} (lines ${lines}), ${base === 0 ? "and may name none" : `above its baseline of ${base}`}: read what it needs from the provider's descriptor instead`);
			} else if (n < base) {
				problems.push(`${file} names "${id}" ${n} time${n === 1 ? "" : "s"}, below its baseline of ${base} (${baseline[file].why}): lower BASELINE in scripts/check-vendor-ids.mjs to ${n}`);
			}
		}
	}
	return problems;
}

/** serve's src/. */
export const SRC = fileURLToPath(new URL("../src", import.meta.url));
