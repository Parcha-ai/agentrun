// The dev box image on real Docker (AGENTRUN_COMPUTER_LIVE_DOCKER=1 only): box/dev built FROM this release's published
// box image (boxImageRef, pulled from GHCR), or AGENTRUN_BOX_DEV_IMAGE when it names one already built, then used as
// a computer's tools use it: as agentrun-tool (uid 2510), with only PATH and HOME=/tmp, no root. It starts Postgres and
// Valkey with agentrun-dev-services, then reads, writes and stops them, and finds a port another server holds refused
// and that server left running. It also compiles C and Go, runs bun, uv, pnpm
// and both Nodes, runs a tmux session, brings up loopback in a network namespace of its own, slows a program's calls with
// strace, and finds op to be the shim, not the 1Password CLI. Needs `npm run build` and network for the build.
// A build takes a few minutes, so it runs only with AGENTRUN_BOX_DEV_LIVE=1 too (or AGENTRUN_BOX_DEV_IMAGE), and only on
// amd64, the one platform the box image is published for. The image it tags is removed after.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { boxImageRef } from "../../dist/box-image.js";
import { devRecipeHash } from "../../box/recipe.mjs";

const LIVE = process.env.AGENTRUN_COMPUTER_LIVE_DOCKER === "1";
const GIVEN = process.env.AGENTRUN_BOX_DEV_IMAGE;
const SKIP = !LIVE ? "set AGENTRUN_COMPUTER_LIVE_DOCKER=1 to run on real Docker"
	: GIVEN === undefined && process.env.AGENTRUN_BOX_DEV_LIVE !== "1" ? "set AGENTRUN_BOX_DEV_LIVE=1 to build the dev box image, or AGENTRUN_BOX_DEV_IMAGE to name one built"
	: process.arch !== "x64" ? "the box image is published for amd64 alone"
	: false;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
/** This checkout's helper, over the image's: the same file in an image built here, and the source's in one given. */
const SERVICES = fileURLToPath(new URL("../../box/dev/agentrun-dev-services", import.meta.url));
/** A computer's tool: uid 2510, PATH and HOME alone, with an init that reaps the daemons the helper starts. */
const asTool = (image, script, ...options) => docker("run", "--rm", "--init", ...options, "--user", "2510:2510", "--env", "HOME=/tmp", "--env", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "--volume", `${SERVICES}:/usr/local/bin/agentrun-dev-services:ro`, image, "sh", "-ec", script);

describe("the dev box image on real Docker", { skip: SKIP }, () => {
	const image = GIVEN ?? `agentrun-box-dev-test:${devRecipeHash()}`;

	before(() => {
		if (GIVEN) return;
		docker("build", "--build-arg", `BOX_IMAGE=${boxImageRef()}`, "--tag", image, fileURLToPath(new URL("../../box/dev/", import.meta.url)));
	});

	after(() => {
		if (GIVEN) return;
		try {
			docker("image", "rm", "--force", image);
		} catch {
			// Never built.
		}
	});

	it("starts Postgres with pgvector and Valkey as the tool user on loopback, serves both, and stops them", () => {
		const out = asTool(image, `
			eval "$(agentrun-dev-services start)"
			psql -tAc "create extension vector; select array[1,2,3]::vector <-> array[1,2,4]::vector"
			redis-cli -u "$REDIS_URL" set k v >/dev/null && redis-cli -u "$REDIS_URL" get k
			agentrun-dev-services status
			agentrun-dev-services stop
			agentrun-dev-services status || echo down
			id -u`);
		assert.deepEqual(out.trim().split("\n"), ["CREATE EXTENSION", "1", "v", "postgres: up on 127.0.0.1:5432", "valkey: up on 127.0.0.1:6379", "postgres: down", "valkey: down", "down", "2510"]);
	});

	it("refuses a port another server answers on before starting either server, stops only its own servers, and names the port a running cluster is on", () => {
		const out = asTool(image, `
			valkey-server --port 6390 --bind 127.0.0.1 --daemonize yes --save '' --appendonly no --logfile /tmp/other.log
			until [ "$(redis-cli -p 6390 ping 2>/dev/null)" = PONG ]; do sleep 0.1; done
			if AGENTRUN_DEV_REDIS_PORT=6390 agentrun-dev-services start >/dev/null 2>/tmp/err; then echo started; else tail -n 1 /tmp/err; fi
			agentrun-dev-services status || true
			agentrun-dev-services stop
			redis-cli -p 6390 ping
			agentrun-dev-services start >/dev/null
			if AGENTRUN_DEV_PG_PORT=5433 agentrun-dev-services start >/dev/null 2>/tmp/err; then echo started; else tail -n 1 /tmp/err; fi
			agentrun-dev-services stop`);
		assert.deepEqual(out.trim().split("\n"), [
			"agentrun-dev-services: another server answers on 127.0.0.1:6390: set AGENTRUN_DEV_REDIS_PORT to a free port",
			"postgres: down",
			"valkey: down",
			"PONG",
			"agentrun-dev-services: this folder's postgres runs on port 5432, not 5433: run stop first, or set AGENTRUN_DEV_PG_PORT=5432",
		]);
	});

	it("leaves alone the processes stale pid files name after a restart, starts over them, and waits on a valkey it reuses", () => {
		const out = asTool(image, `
			s=$HOME/.agentrun-dev-services
			agentrun-dev-services start >/dev/null
			cp "$s/pg/postmaster.pid" /tmp/postmaster.pid
			agentrun-dev-services stop
			# As after a restart: the files name pids that are now another valkey-server's (E) and a sleep's (G).
			mkdir -p /tmp/other
			valkey-server --port 6391 --bind 127.0.0.1 --dir /tmp/other --daemonize yes --pidfile /tmp/other/v.pid --save '' --appendonly no --logfile /tmp/other.log
			until [ "$(redis-cli -p 6391 ping 2>/dev/null)" = PONG ] && [ -s /tmp/other/v.pid ]; do sleep 0.1; done
			cat /tmp/other/v.pid > "$s/run/valkey.pid"; echo 6379 > "$s/run/valkey.port"
			sleep 300 & sleeper=$!
			{ echo "$sleeper"; sed 1d /tmp/postmaster.pid; } > "$s/pg/postmaster.pid"
			agentrun-dev-services status || true
			agentrun-dev-services stop 2>/dev/null
			redis-cli -p 6391 ping
			kill -0 "$sleeper" && echo sleep-alive
			eval "$(agentrun-dev-services start 2>/dev/null)"
			psql -tAc "select 1"
			# A valkey of this folder's that runs but does not answer: start waits on it, then says so.
			kill -STOP "$(cat "$s/run/valkey.pid")"
			if agentrun-dev-services start >/dev/null 2>/tmp/err; then echo started; else grep -o "valkey does not answer on 127.0.0.1:6379 within 10 s" /tmp/err; fi
			kill -CONT "$(cat "$s/run/valkey.pid")"
			agentrun-dev-services stop
			kill "$sleeper"`);
		assert.deepEqual(out.trim().split("\n"), [
			"postgres: down",
			"valkey: down",
			"PONG",
			"sleep-alive",
			"1",
			"valkey does not answer on 127.0.0.1:6379 within 10 s",
		]);
	});

	it("lets two starts on one folder take turns: one cluster, both report it, and the lock ends with the script", () => {
		const out = asTool(image, `
			agentrun-dev-services start >/tmp/a 2>&1 & a=$!
			agentrun-dev-services start >/tmp/b 2>&1 & b=$!
			wait "$a"; echo "a=$?"; wait "$b"; echo "b=$?"
			echo "postmasters=$(pgrep -c -f '^/usr/lib/postgresql/17/bin/postgres -D')"
			timeout 20 agentrun-dev-services start >/dev/null && echo third-start
			agentrun-dev-services stop`);
		assert.deepEqual(out.trim().split("\n"), ["a=0", "b=0", "postmasters=1", "third-start"]);
	});

	it("rolls a failed start back whatever failed, and leaves other ports' sockets in its run folder", () => {
		const out = asTool(image, `
			s=$HOME/.agentrun-dev-services
			# Another instance's live socket and lock on 5440 in this run folder.
			mkdir -p "$s/run"
			sleep 300 & other=$!
			printf '%s\n/tmp/other/pg\n1765000000\n5440\n%s\n' "$other" "$s/run" > "$s/run/.s.PGSQL.5440.lock"
			: > "$s/run/.s.PGSQL.5440"
			agentrun-dev-services start >/dev/null && agentrun-dev-services stop
			# A stale postmaster.pid (its pid a sleep's) that records port 5440: the live pair stays all the same.
			sleep 300 & stale=$!
			printf '%s\n%s\n1765000000\n5440\n' "$stale" "$s/pg" > "$s/pg/postmaster.pid"
			agentrun-dev-services start >/dev/null 2>&1 && agentrun-dev-services stop 2>/dev/null
			kill "$other" "$stale"
			ls -A "$s/run" | grep PGSQL | sort
			# A valkey.log that is a folder: valkey cannot start, and reading its log fails too.
			rm -f "$s/valkey.log" && mkdir "$s/valkey.log"
			if agentrun-dev-services start >/dev/null 2>&1; then echo started; else echo refused; fi
			echo "postmasters=$(pgrep -c -f '^/usr/lib/postgresql/17/bin/postgres -D' || true)"
			rm -rf "$s/valkey.log"
			# A start whose lines cannot be written is rolled back too.
			if agentrun-dev-services start >/dev/full 2>/dev/null; then echo started; else echo refused; fi
			echo "postmasters=$(pgrep -c -f '^/usr/lib/postgresql/17/bin/postgres -D' || true)"
			# A relative folder is this folder's, made absolute, for servers that change into their data folders.
			cd /tmp && AGENTRUN_DEV_SERVICES_DIR=dev-data agentrun-dev-services start >/dev/null && AGENTRUN_DEV_SERVICES_DIR=dev-data agentrun-dev-services status
			AGENTRUN_DEV_SERVICES_DIR=dev-data agentrun-dev-services stop`);
		assert.deepEqual(out.trim().split("\n"), [".s.PGSQL.5440", ".s.PGSQL.5440.lock", "refused", "postmasters=0", "refused", "postmasters=0", "postgres: up on 127.0.0.1:5432", "valkey: up on 127.0.0.1:6379"]);
	});

	it("runs a tmux session as the tool user: starts it detached, types into it, captures its pane and ends it", () => {
		const out = asTool(image, `
			tmux -V
			tmux -f /dev/null new-session -d -x 100 -y 30 -s t sh
			tmux send-keys -t t 'echo pane-$((40 + 2))' Enter
			for i in $(seq 100); do tmux capture-pane -p -t t | grep -qx pane-42 && break; sleep 0.1; done
			tmux capture-pane -p -t t | grep -x pane-42
			tmux kill-session -t t
			tmux has-session -t t 2>/dev/null || echo ended
			id -u`);
		const lines = out.trim().split("\n");
		assert.match(lines[0], /^tmux \d/);
		assert.deepEqual(lines.slice(1), ["pane-42", "ended", "2510"]);
	});

	it("brings up loopback in a network namespace of the tool user's own, and slows one path's lookups with strace, with no file capability on either tool", () => {
		// Docker's default seccomp filter refuses a user namespace to a user that is not root, so it is off here.
		const out = asTool(image, `
			unshare -rn sh -ec 'ip link set lo up; ip -o link show up | cut -d: -f2; ip route show | wc -l'
			mkdir /tmp/slow
			began=$(date +%s%N)
			strace -f -o /dev/null -P /tmp/slow -e trace=statx,newfstatat -e inject=statx,newfstatat:delay_enter=500000 stat -c %F /tmp/slow
			[ $((($(date +%s%N) - began) / 1000000)) -ge 500 ] && echo slowed
			getcap "$(readlink -f "$(command -v ip)")" "$(command -v strace)" | grep . || echo no-capability
			id -u`, "--security-opt", "seccomp=unconfined");
		assert.deepEqual(out.trim().split("\n").map((line) => line.trim()), ["lo", "0", "directory", "slowed", "no-capability", "2510"]);
	});

	it("builds C and Go, runs bun, uv, pnpm and both Nodes at their pins, and has no way to root", () => {
		const out = asTool(image, `
			cd "$(mktemp -d)"
			printf '#include <stdio.h>\\nint main(void){puts("c");return 0;}\\n' > c.c && gcc c.c -o c && ./c
			printf 'package main\\nimport "fmt"\\nfunc main(){fmt.Println("go")}\\n' > m.go && go run m.go
			echo 'console.log("bun")' > b.ts && bun b.ts
			uv venv -q v && echo uv
			node --version; node22 --version; pnpm --version; make --version | head -1
			command -v sudo || echo no-sudo
			head -1 "$(command -v op)"
			find / -xdev -type f -perm /6000 2>/dev/null | LC_ALL=C sort | LC_ALL=C comm -13 /usr/local/share/agentrun-box-dev/base-setid - | grep . || echo no-new-setid
			stat -c %A /usr/lib/openssh/ssh-keysign /usr/bin/ssh-agent`);
		const lines = out.trim().split("\n");
		assert.deepEqual(lines.slice(0, 4), ["c", "go", "bun", "uv"]);
		assert.match(lines[4], /^v24\./);
		assert.match(lines[5], /^v22\./);
		assert.equal(`pnpm@${lines[6]}`, JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")).packageManager);
		assert.match(lines[7], /^GNU Make /);
		assert.deepEqual(lines.slice(8), ["no-sudo", "#!/bin/sh", "no-new-setid", "-rwxr-xr-x", "-rwxr-xr-x"]);
	});
});
