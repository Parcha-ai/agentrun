// The workspace disk's view (src/mount-archil.ts VIEW), the package's root script that puts the disk's shared folders
// read-only at /ws: run for real, as root in a user and mount namespace of the test's own, with an archil client that
// mounts a tmpfs where the real one mounts the disk. What it proves: /ws holds desk/ and repos/ and no other folder of
// the disk (no agent's runs), a write anywhere under it fails with EROFS (the kernel's read-only mounts, whatever the
// client allows), the client's own mount stays behind a folder root alone enters, the token reaches the client in its
// environment alone (never an argument), and it is in nothing printed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as computer from "../dist/index.js";

const TOKEN = "tok-view-0123456789abcdef";
const DISK = "dsk-00000000000baf76";
const REGION = "aws-us-east-1";

/** Whether this machine lets a user make a user and mount namespace and mount a tmpfs in it. */
const namespaces = spawnSync("unshare", ["-rm", "sh", "-c", "d=$(mktemp -d) && mount -t tmpfs t \"$d\""], { encoding: "utf8" }).status === 0;

/** Runs VIEW as root in a namespace of its own, then probes /ws from inside it. */
function runView(t, { stub = "mount", folders = ["desk", "repos"], before = "" } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "archil-view-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const archil = join(dir, "archil");
	// The client: `mount --read-only <disk> <at> --region <region>` mounts a tmpfs at <at> laid out as a workspace disk; it
	// records its argv and whether the token came in its environment; set-cache-expiry records its argv.
	const laid = [...folders.map((name) => `mkdir "$4/${name}" && echo "shared ${name}" > "$4/${name}/seen"`),
		'if [ -d "$4/repos" ]; then mkdir -p "$4/repos/acme/web.git@2/objects" && echo object > "$4/repos/acme/web.git@2/objects/one"; fi',
		'mkdir -p "$4/agents/a2/runs/r1/work" "$4/agents/a1/runs/r2" "$4/wt" "$4/.model-logins"', 'echo private > "$4/agents/a2/runs/r1/work/answer"',
		'if [ -d "$4/desk" ]; then ln -s ../agents/a2/runs/r1/work/answer "$4/desk/link"; fi'].join(" && ");
	writeFileSync(
		archil,
		[
			"#!/bin/sh",
			`state=${dir}`,
			'case "$1" in',
			stub === "mount" ? `  mount) mount -t tmpfs tmpfs "$4" && ${laid} && printf "%s\\n" "$@" > "$state/argv" && printf "%s" "\${ARCHIL_MOUNT_TOKEN-}" > "$state/env" ;;` : '  mount) echo "refused" >&2; exit 7 ;;',
			'  set-cache-expiry) printf "%s\\n" "$@" > "$state/cache" ;;',
			"esac",
		].join("\n"),
		{ mode: 0o755 },
	);
	const view = join(dir, "ws");
	const at = join(dir, "view", "disk");
	const probe = [
		before,
		'sh -c "$VIEW" sh "$DISK" "$REGION" "$V" "$AT" "$ARCHIL" < "$TOKENFILE"; echo "rc=$?"',
		'awk -v m="$V" \'$2 == m || index($2, m "/") == 1 { print "mount=" substr($2, length(m) + 1) " " $3 " " substr($4, 1, 2) }\' /proc/self/mounts',
		'echo "tree=$(cd "$V" 2>/dev/null && find . -mindepth 1 -maxdepth 1 | sort | tr "\\n" " ")"',
		'echo "desk=$(cat "$V/desk/seen" 2>/dev/null)"',
		'echo "repos=$(cat "$V/repos/seen" 2>/dev/null)"',
		'echo "link=$(cat "$V/desk/link" 2>/dev/null)"',
		'echo "mirror=$(cat "$V/repos/acme/web.git@2/objects/one" 2>/dev/null)"',
		'for f in intrude desk/intrude repos/intrude; do if (echo x > "$V/$f") 2>>"$S/werr"; then echo write=ok; else echo write=refused; fi; done',
		'if mkdir "$V/newdir" 2>/dev/null; then echo mkdir=ok; else echo mkdir=refused; fi',
		'echo "parent=$(stat -c %a "${AT%/*}")"',
		'sh -c "$VIEW" sh "$DISK" "$REGION" "$V" "$AT" "$ARCHIL" < "$TOKENFILE"; echo "again=$?"',
	].join("\n");
	const tokenFile = join(dir, "token");
	writeFileSync(tokenFile, `${TOKEN}\n`);
	const ran = spawnSync("unshare", ["-rm", "sh", "-c", probe], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, VIEW: computer.ARCHIL_VIEW, DISK, REGION, V: view, AT: at, ARCHIL: archil, TOKENFILE: tokenFile, S: dir },
	});
	const read = (name) => {
		try {
			return readFileSync(join(dir, name), "utf8");
		} catch {
			return undefined;
		}
	};
	return { ran, out: `${ran.stdout}${ran.stderr}`, read };
}

test("VIEW puts the disk's desk/ and repos/ read-only at /ws and no other folder: no agent's runs have a path there, every write fails with EROFS, the client's own mountpoint is behind a root-only folder, and a second run is nothing to do", { skip: !namespaces && "no unprivileged user namespaces here" }, (t) => {
	const { ran, out, read } = runView(t);
	assert.equal(ran.status, 0, out);
	assert.match(out, /^rc=0$/m);
	assert.deepEqual(out.match(/^mount=.*$/gm), ["mount= tmpfs ro", "mount=/desk tmpfs ro", "mount=/repos tmpfs ro"], out);
	assert.match(out, /^tree=\.\/desk \.\/repos $/m, "no agents/, wt/ or .model-logins");
	assert.match(out, /^desk=shared desk$/m);
	assert.match(out, /^repos=shared repos$/m);
	assert.match(out, /^mirror=object$/m, "a mirror generation's objects, which a clone's alternates name");
	assert.match(out, /^link=$/m, "a link from a shared folder to another agent's run leads nowhere");
	assert.deepEqual(out.match(/^write=.*$/gm), ["write=refused", "write=refused", "write=refused"]);
	assert.equal((read("werr") ?? "").match(/Read-only file system/g)?.length, 3, "each write fails with EROFS");
	assert.match(out, /^mkdir=refused$/m);
	assert.match(out, /^parent=700$/m, "the client's own mountpoint is in a folder root alone enters");
	assert.match(out, /^again=0$/m, "a view there already is nothing to do");
	assert.match(out, /is mounted already/);
	assert.deepEqual((read("argv") ?? "").trim().split("\n"), ["mount", "--read-only", DISK, join(ranDir(read), "view", "disk"), "--region", REGION]);
	assert.equal(read("env"), TOKEN, "the token reaches the client in its environment");
	assert.ok(!(read("argv") ?? "").includes(TOKEN), "never as an argument");
	assert.equal((read("cache") ?? "").trim().split("\n").slice(0, 3).join(" "), "set-cache-expiry --readdir-expiry 2", "the listing cache is 2 s");
	assert.ok(!out.includes(TOKEN), "nothing printed holds the token");
});

test("VIEW: a client that refuses exits with its code and binds nothing; no token on fd 0 is refused", { skip: !namespaces && "no unprivileged user namespaces here" }, (t) => {
	const { out } = runView(t, { stub: "refuse" });
	assert.match(out, /^rc=7$/m);
	assert.doesNotMatch(out, /^opts=/m, "nothing at /ws");
	assert.ok(!out.includes(TOKEN));
	const empty = spawnSync("sh", ["-c", computer.ARCHIL_VIEW, "sh", DISK, REGION, "/nonexistent-ws", "/nonexistent/at", "/bin/false"], { input: "", encoding: "utf8" });
	assert.equal(empty.status, 2);
});

test("VIEW: a folder the disk does not have yet is an empty one, and the view still mounts", { skip: !namespaces && "no unprivileged user namespaces here" }, (t) => {
	const { out } = runView(t, { folders: ["desk"] });
	assert.match(out, /^rc=0$/m, out);
	assert.match(out, /the disk has no repos\/ folder/);
	assert.match(out, /^tree=\.\/desk \.\/repos $/m);
	assert.match(out, /^desk=shared desk$/m);
	assert.match(out, /^repos=$/m);
	assert.match(out, /^again=0$/m);
});

test("VIEW: the whole disk an earlier build mounted at /ws is refused, never answered as mounted", { skip: !namespaces && "no unprivileged user namespaces here" }, (t) => {
	const { out } = runView(t, { before: 'mkdir -p "$V" && mount -t tmpfs tmpfs "$V"' });
	assert.match(out, /^rc=2$/m, out);
	assert.match(out, /holds another mount.*release this computer/);
});

/** The temp folder the stub ran in, from the argv it recorded (its mountpoint's grandparent). */
function ranDir(read) {
	const at = (read("argv") ?? "").trim().split("\n")[3] ?? "";
	return at.replace(/\/view\/disk$/, "");
}
