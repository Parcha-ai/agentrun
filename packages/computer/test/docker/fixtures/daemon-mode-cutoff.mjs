import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import "../teardown.mjs";
import { CUTOFF_WAIT_MS } from "../cutoff-observer.mjs";
import { createDaemonModeComputer, daemonModeFixture } from "../daemon-mode-fixture.mjs";

test("holds the daemon-mode computer for the cutoff observer", async (t) => {
	const { dir, provider } = daemonModeFixture();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ref = await createDaemonModeComputer(provider);
	console.log(`teardown-ready: ${ref.name}`);
	await sleep(CUTOFF_WAIT_MS);
	assert.fail("the nested run did not receive SIGTERM");
});
