import assert from "node:assert/strict";
import { test } from "node:test";
import { isMain } from "../../../../scripts/is-main.mjs";
import { startUpstream } from "../../dist/runner/codex-upstream.js";

export async function openCodex(t, command, args, wellFormed) {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "agentrun-upstream-well-formed-"));
  let app, group;
  // Stop pipe holders immediately on CLI exit. Never signal the same group id again at teardown.
  const stopGroup = () => {
    const pid = group;
    group = undefined;
    if (pid === undefined) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  t.after(() => {
    try {
      stopGroup();
    } finally {
      for (const pipe of app?.stdio ?? []) pipe.destroy();
      rmSync(home, { recursive: true, force: true });
    }
  });
  // No turn runs, so the provider is never called: nothing listens on its port.
  writeFileSync(join(home, "config.toml"), 'model = "stand-in"\nmodel_provider = "none"\n[model_providers.none]\nname = "none"\nbase_url = "http://127.0.0.1:9/v1"\nenv_key = "NONE_KEY"\nwire_api = "responses"\n');
  app = spawn(command, args, { detached: true, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, NONE_KEY: "x" }, stdio: ["pipe", "pipe", "pipe"] });
  group = app.pid;
  app.once("exit", stopGroup);
  const stderr = [];
  app.stderr.setEncoding("utf8").on("data", (chunk) => stderr.push(chunk));
  const upstream = startUpstream({ input: app.stdin, output: app.stdout, version: "0.174.0", wellFormed });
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
    sleep 60 &
    echo "$$ $!" > "$1"
    while read -r request; do
      echo "$request" >> "$1"
      case "$request" in
        *"$2"*) if [ "$3" = exit ]; then exit; fi; wait; break ;;
        *'"initialize"'*) echo '{"id":"agentrun-upstream-initialize","result":{}}' ;;
      esac
    done`;
  test("stalled app-server", { timeout: 1500 }, t => openCodex(t, "/bin/sh", ["-c", stub, "codex", ...process.argv.slice(2)], value => value));
}
