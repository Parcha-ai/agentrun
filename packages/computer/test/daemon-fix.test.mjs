// What a missing computerd build says to do (src/daemon-fix.ts): a source checkout, with the daemon's Go source beside
// the package's dist, builds it; an installed package, which ships the build and no source, is reinstalled.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { daemonFix } from "../dist/daemon-fix.js";

const BUILD = "run `pnpm --filter @parcha/agentrun-computer run build:daemon`";
const REINSTALL = "reinstall @parcha/agentrun-computer";

test("daemonFix: build:daemon where daemon/go.mod sits beside dist, a reinstall where it does not", (t) => {
	const root = mkdtempSync(join(tmpdir(), "computer-daemon-fix-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "checkout");
	mkdirSync(join(checkout, "daemon"), { recursive: true });
	mkdirSync(join(checkout, "dist"));
	writeFileSync(join(checkout, "daemon", "go.mod"), "module example.com/computerd\n");
	assert.equal(daemonFix(checkout), BUILD);
	const installed = join(root, "installed");
	mkdirSync(join(installed, "dist"), { recursive: true });
	assert.equal(daemonFix(installed), REINSTALL);
	// A daemon directory with no go.mod is no source.
	mkdirSync(join(installed, "daemon"));
	assert.equal(daemonFix(installed), REINSTALL);
});

test("daemonFix with no root reads this package's own: this repository is a source checkout", () => {
	assert.equal(daemonFix(), BUILD);
});
