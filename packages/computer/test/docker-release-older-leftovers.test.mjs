// releaseOlder on Docker removes what the run's ended claims left with no computer: the egress proxy and volume of a
// create cut off between its proxy and its computer's docker run, however young (those claims are over, so no create of
// theirs is under way). Only the run's own parts below the epoch go: the current claim's, one with no epoch, another
// run's (a create of its own under way) and a proxy whose computer is there all stay. A sweep that fails leaves the
// release incomplete, in words. Against the fake docker in test/fake-docker.mjs; no Docker is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseOlder } from "../dist/index.js";
import { DockerProvider } from "../dist/docker.js";
import { allowed, fakeDocker } from "./fake-docker.mjs";

const ALLOW = ["pypi.org"];
const proxyOf = (name) => `${name}-egress`;
const labelsOf = (run, epoch) => ({ "agentrun.run": run, ...(epoch === undefined ? {} : { "agentrun.epoch": String(epoch) }) });
/** A computer with its proxy and volume, all made just now (well inside the leftover grace). */
const young = (name, labels) => {
	const made = allowed({ name, allow: ALLOW, labels, proxy: { created: new Date().toISOString() } });
	return { containers: made.containers, volumes: made.volumes.map((volume) => ({ ...volume, CreatedAt: new Date().toISOString() })) };
};
/** A create cut off between its proxy and its computer just now: the young proxy and volume, no computer. */
const cutOff = (name, labels) => {
	const made = young(name, labels);
	return { containers: made.containers.filter((one) => one.Name !== `/${name}`), volumes: made.volumes };
};
const seeded = (...parts) => ({ containers: parts.flatMap((one) => one.containers), volumes: parts.flatMap((one) => one.volumes) });

const A1 = "computer-0000000000a1"; // run-a, epoch 1: a claim that is over
const A2 = "computer-0000000000a2"; // run-a, epoch 2: a claim that is over
const A3 = "computer-0000000000a3"; // run-a, epoch 3: the claim releaseOlder is for, its create under way
const A0 = "computer-0000000000a0"; // run-a, no epoch label
const B1 = "computer-0000000000b1"; // run-b, epoch 1: another run's create under way
const B2 = "computer-0000000000b2"; // run-b, epoch 1: another run's live computer

test("releaseOlder removes the run's cut-off creates below the epoch, however young, and nothing of the current claim's, an unlabelled epoch's or another run's", async () => {
	const { provider, names, volumeNames } = fakeDocker(seeded(
		cutOff(A1, labelsOf("run-a", 1)), cutOff(A2, labelsOf("run-a", 2)), cutOff(A3, labelsOf("run-a", 3)), cutOff(A0, labelsOf("run-a")),
		cutOff(B1, labelsOf("run-b", 1)), young(B2, labelsOf("run-b", 1)),
	));
	const done = await releaseOlder(provider, "run-a", 3);
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.deepEqual(done.value.released, []);
	assert.deepEqual(done.value.leftovers.sort(), [proxyOf(A1), `${proxyOf(A1)} (volume)`, proxyOf(A2), `${proxyOf(A2)} (volume)`]);
	// The current claim's create and the part with no epoch keep the grace; run-b's create under way and its live
	// computer, proxy and volume are never read as run-a's.
	assert.deepEqual(names().sort(), [proxyOf(A0), proxyOf(A3), B2, proxyOf(B1), proxyOf(B2)].sort());
	assert.deepEqual(volumeNames().sort(), [proxyOf(A0), proxyOf(A3), proxyOf(B1), proxyOf(B2)].sort());
});

test("releaseOlder deletes an older claim's computer, then sweeps: the computer takes its own proxy, and a cut-off create's goes too", async () => {
	const { provider, names, volumeNames } = fakeDocker(seeded(young(A1, labelsOf("run-a", 1)), cutOff(A2, labelsOf("run-a", 2))));
	const done = await releaseOlder(provider, "run-a", 3);
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.deepEqual(done.value.released.map((ref) => ref.name), [A1]);
	assert.deepEqual(done.value.leftovers.sort(), [proxyOf(A2), `${proxyOf(A2)} (volume)`]);
	assert.deepEqual([names(), volumeNames()], [[], []]);
});

test("fail closed: with claimsBelow, a proxy whose computer is there is never removed, however young and whatever its epoch", async () => {
	const { provider, names, volumeNames, calls } = fakeDocker(young(A1, labelsOf("run-a", 1)));
	const swept = await provider.sweepLeftovers({ labels: labelsOf("run-a"), now: new Date(), claimsBelow: 3 });
	assert.equal(swept.ok, true, JSON.stringify(swept));
	assert.deepEqual(swept.value, []);
	assert.deepEqual([names().sort(), volumeNames()], [[A1, proxyOf(A1)], [proxyOf(A1)]]);
	assert.ok(calls().some((args) => args[0] === "inspect" && args.at(-1) === A1), "the computer was read");
	assert.ok(!calls().some((args) => args[0] === "rm" || (args[0] === "volume" && args[1] === "rm")), "no removal");
});

test("claimsBelow is refused without the run's label, or with one that is not an epoch: nothing is listed or removed", async () => {
	const { provider, names, calls } = fakeDocker(seeded(cutOff(A1, labelsOf("run-a", 1))));
	for (const [labels, claimsBelow] of [[{}, 3], [labelsOf("run-a"), -1], [labelsOf("run-a"), 1.5]]) {
		const swept = await provider.sweepLeftovers({ labels, now: new Date(), claimsBelow });
		assert.equal(swept.ok, false, JSON.stringify({ labels, claimsBelow }));
		assert.equal(swept.error.code, "invalid");
	}
	assert.deepEqual(names(), [proxyOf(A1)]);
	assert.deepEqual(calls(), []);
});

/** Computer `name` whose docker run landed after its cut-off create's proxy and volume were swept: Docker made a volume
 *  of the proxy's name for its mount, with `labels` (none: null), and there is no proxy. */
const landedLate = (name, labels, volumeLabels = null) => {
	const made = allowed({ name, allow: ALLOW, labels, proxy: null });
	return { containers: made.containers, volumes: [{ Name: proxyOf(name), Labels: volumeLabels, CreatedAt: new Date().toISOString(), Driver: "local" }] };
};

test("a computer whose docker run landed after its parts were swept: its delete removes the volume Docker made for its mount", async () => {
	const { provider, names, volumeNames } = fakeDocker(seeded(landedLate(A1, labelsOf("run-a", 1))));
	const done = await releaseOlder(provider, "run-a", 3);
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.deepEqual(done.value.released.map((ref) => ref.name), [A1]);
	assert.deepEqual([names(), volumeNames()], [[], []]);
});

test("a computer's delete never removes a volume of its proxy's name that carries a label it did not find, nor one it does not mount", async () => {
	// A1 mounts a volume of its proxy's name that someone labelled; A2 mounts none (no network), and a volume of its
	// proxy's name with no label is there anyway.
	const other = landedLate(A1, labelsOf("run-a", 1), { "someone.else": "1" });
	const bare = allowed({ name: A2, allow: ALLOW, labels: labelsOf("run-a", 2), proxy: null });
	bare.containers[0].Mounts = bare.containers[0].Mounts.filter((mount) => mount.Name !== proxyOf(A2));
	const { provider, names, volumeNames } = fakeDocker({ containers: [...other.containers, ...bare.containers], volumes: [...other.volumes, { Name: proxyOf(A2), Labels: null, CreatedAt: new Date().toISOString(), Driver: "local" }] });
	const done = await releaseOlder(provider, "run-a", 3);
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.deepEqual(done.value.released.map((ref) => ref.name).sort(), [A1, A2]);
	assert.deepEqual(names(), []);
	assert.deepEqual(volumeNames().sort(), [proxyOf(A1), proxyOf(A2)]);
});

test("a computer whose egress mount could not be read is not removed, so a later delete still finds the volume Docker made for it", async (t) => {
	const fake = fakeDocker(seeded(landedLate(A1, labelsOf("run-a", 1))));
	// A docker in front of the fake one whose reads of A1 fail while the flag file is there, as a daemon that errs.
	const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "release-older-leftovers-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const flag = join(dir, "failing");
	writeFileSync(flag, "");
	const program = join(dir, "docker");
	writeFileSync(program, ["#!/bin/sh", `if [ -e '${flag}' ] && [ "$1" = inspect ]; then for arg in "$@"; do last=$arg; done; if [ "$last" = ${A1} ]; then echo "Error response from daemon: the read failed" >&2; exit 1; fi; fi`, `exec '${fake.program}' "$@"`, ""].join("\n"));
	chmodSync(program, 0o755);
	const provider = new DockerProvider({ ...fake.options, docker: program });
	const failed = await releaseOlder(provider, "run-a", 3);
	assert.equal(failed.ok, false, JSON.stringify(failed));
	assert.match(failed.error.message, /could not release computer-0000000000a1 .*was not removed: its egress mount could not be read, .*the read failed/);
	assert.deepEqual([fake.names(), fake.volumeNames()], [[A1], [proxyOf(A1)]], "nothing was removed");
	rmSync(flag);
	const done = await releaseOlder(provider, "run-a", 3);
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.deepEqual([fake.names(), fake.volumeNames()], [[], []], "the next delete removed the computer and its volume");
});

test("a computer whose docker run landed after its parts were swept: a release whose volume rm fails is incomplete, and the next one removes the volume", async (t) => {
	const fake = fakeDocker();
	// A docker in front of the fake one whose volume rm fails while the flag file is there, as a daemon that errs after
	// the computer is gone: the release's delete and its sweep both fail to remove the volume.
	const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "release-older-leftovers-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const flag = join(dir, "failing");
	const program = join(dir, "docker");
	writeFileSync(program, ["#!/bin/sh", `if [ -e '${flag}' ] && [ "$1" = volume ] && [ "$2" = rm ]; then echo "Error response from daemon: the rm failed" >&2; exit 1; fi`, `exec '${fake.program}' "$@"`, ""].join("\n"));
	chmodSync(program, 0o755);
	const provider = new DockerProvider({ ...fake.options, docker: program });
	const made = await provider.create({ image: "debian:bookworm-slim", lifetimeMs: 600_000, network: { allow: ALLOW }, labels: labelsOf("run-a", 1) }, { requestId: "landed-late-rm-fails" });
	assert.equal(made.ok, true, JSON.stringify(made));
	const { name } = made.value;
	// The create's docker run of the computer, landing after its create was cut off and its proxy and volume swept: it is
	// run again, as the provider asked for it, once the computer, the proxy and the volume are gone, so Docker makes the
	// volume for its mount.
	const run = fake.calls().find((args) => args[0] === "run" && args.some((arg) => arg.startsWith(`type=volume,src=${proxyOf(name)},dst=/opt/agentrun/egress,`)));
	execFileSync(fake.program, ["rm", "--force", name, proxyOf(name)]);
	execFileSync(fake.program, ["volume", "rm", "--force", proxyOf(name)]);
	execFileSync(fake.program, run);
	assert.deepEqual([fake.names(), fake.volumeNames()], [[name], [proxyOf(name)]], "the computer runs with no proxy, its volume Docker's");
	writeFileSync(flag, "");
	const failed = await releaseOlder(provider, "run-a", 3);
	assert.equal(failed.ok, false, `the volume is still there, so the release is not complete: ${JSON.stringify(failed)}`);
	assert.match(failed.error.message, /the rm failed/);
	assert.deepEqual([fake.names(), fake.volumeNames()], [[], [proxyOf(name)]], "the computer went; its volume stayed");
	rmSync(flag);
	const done = await releaseOlder(provider, "run-a", 3);
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.deepEqual([fake.names(), fake.volumeNames()], [[], []], "the next release removed the volume");
});

test("a sweep that fails leaves releaseOlder incomplete, naming what it released and what it could not remove", async (t) => {
	const fake = fakeDocker(seeded(young(A1, labelsOf("run-a", 1)), cutOff(A2, labelsOf("run-a", 2))));
	// A docker in front of the fake one that fails the sweep's lists (by the egress label alone), as a daemon that errs.
	const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "release-older-leftovers-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const program = join(dir, "docker");
	writeFileSync(program, ["#!/bin/sh", 'for arg in "$@"; do', '  if [ "$arg" = label=agentrun.computer.egress ]; then echo "Error response from daemon: the list failed" >&2; exit 1; fi', "done", `exec '${fake.program}' "$@"`, ""].join("\n"));
	chmodSync(program, 0o755);
	const provider = new DockerProvider({ ...fake.options, docker: program });
	const done = await releaseOlder(provider, "run-a", 3);
	assert.equal(done.ok, false, JSON.stringify(done));
	assert.match(done.error.message, /is incomplete: it released computer-0000000000a1, and could not remove what its claims left behind: .*the list failed/);
	assert.deepEqual(fake.names(), [proxyOf(A2)], "the computer and its own proxy went; the cut-off create's proxy is left, said");
});
