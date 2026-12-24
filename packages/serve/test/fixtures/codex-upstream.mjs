import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isMain } from "../../../../scripts/is-main.mjs";
import { startUpstream } from "../../dist/runner/codex-upstream.js";

// Closing the control pipe asks the watcher to kill the group. Wait for both the CLI
// and any remaining writers before removing its home, even on a timed-out test.
async function waitForExit(app, signal) {
  if (app.exitCode === null && app.signalCode === null) await once(app, "exit", { signal });
  for (let poll = 1; ; poll++) {
    try {
      process.kill(-app.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    // Under a non-reaping init, signal 0 still sees zombies. Check the detached
    // session only if it lingers. Without ps, keep waiting for ESRCH.
    if (process.platform === "linux" && poll % 10 === 0) {
      const states = await promisify(execFile)("ps", ["--sid", String(app.pid), "-o", "stat="], { signal })
        .then(({ stdout }) => stdout.trim().split(/\s+/), () => []);
      if (states.length && states.every(state => state.startsWith("Z"))) return;
    }
    await delay(20, undefined, { signal });
  }
}

export async function removeCodexHome(app, home, signal = AbortSignal.timeout(5_000)) {
  if (app?.pid) await waitForExit(app, signal);
  rmSync(home, { recursive: true, force: true });
}

/** A config whose provider is never called: nothing listens on its port, for a test that runs no turn. */
const NO_TURN = 'model = "stand-in"\nmodel_provider = "none"\n[model_providers.none]\nname = "none"\nbase_url = "http://127.0.0.1:9/v1"\nenv_key = "NONE_KEY"\nwire_api = "responses"\n';

/** `configOf(home)`: the config.toml of a Codex in `home`, its provider's key in NONE_KEY. */
export async function startCodex(t, command, args, configOf = () => NO_TURN) {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "agentrun-upstream-well-formed-"));
  let app;
  t.after(async () => {
    for (const pipe of app?.stdio ?? []) pipe.destroy();
    await removeCodexHome(app, home);
  });
  writeFileSync(join(home, "config.toml"), await configOf(home));
  // A watcher inside the detached group owns the read end of fd 3. EOF on CLI exit,
  // teardown or worker death stops the group while the watcher still belongs to it.
  const watched = '(read -r _; kill -KILL -$$) <&3 >/dev/null 2>&1 & exec 3<&-; exec "$@"';
  app = spawn("/bin/sh", ["-c", watched, "codex-watch", command, ...args], {
    detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, NONE_KEY: "x" },
  });
  app.once("exit", () => app.stdio[3].destroy());
  return { app, home };
}

export async function openCodex(t, command, args, wellFormed, configOf) {
  const { app, home } = await startCodex(t, command, args, configOf);
  const stderr = [];
  app.stderr.setEncoding("utf8").on("data", (chunk) => stderr.push(chunk));
  const upstream = startUpstream({ input: app.stdin, output: app.stdout, version: "0.179.0", wellFormed });
  t.after(() => upstream.close());
  await upstream.ready;
  const got = new Map();
  const client = upstream.attach({ message: (message) => message.id !== undefined && !message.method && got.set(message.id, message), ended: () => undefined });
  const answer = async (id, ms = 8_000) => {
    for (const until = Date.now() + ms; !t.signal.aborted && Date.now() < until; ) {
      if (got.has(id)) return got.get(id);
      if (app.stdout.readableEnded || app.stdout.destroyed) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return undefined;
  };
  client.send({ id: 1, method: "thread/start", params: { cwd: home } });
  const threadId = (await answer(1, 20_000))?.result?.thread?.id;
  assert.ok(threadId, `app-server started a thread: ${stderr.join("").slice(-400)}`);
  return { client, threadId, answer, stderr };
}

if (isMain(import.meta)) {
  // The shell and its child both keep the pipes. Answer only enough to reach the chosen wait.
  const stub = `
    sleep 12 &
    echo "$$ $!" > "$1"
    while read -r request; do
      echo "$request" >> "$1"
      case "$request" in
        *'"initialize"'*)
          if [ "$2" != initialize ] || [ "$3" = cancel ]; then
            echo '{"id":"agentrun-upstream-initialize","result":{}}'
          fi ;;
      esac
      case "$request" in
        *"$2"*) if [ "$3" = exit ]; then exit; fi; wait; break ;;
      esac
    done`;
  const [log, phase, action] = process.argv.slice(2);
  test("stalled app-server", { timeout: 1500 }, t => openCodex(t, "/bin/sh", ["-c", stub, "codex", log, phase, action], message => {
    // The reply proves the shell and its child are running. Kill this worker before t.after can run.
    if (action === "cancel" && message.method === "initialized") process.kill(process.pid, "SIGKILL");
    return message;
  }));
}
