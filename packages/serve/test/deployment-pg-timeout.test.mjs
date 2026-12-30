// Timeout diagnostics for fixtures/deployment-pg.mjs: when waiting for a server times out, the error names whether the
// process is still running or how it exited, and includes the last 100 lines of stdout and stderr with secrets redacted.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { TOKEN, until, watchProcess } from "./fixtures/deployment-pg.mjs";

const spawnScript = (t, name, code, env = {}) => {
  const child = spawn(process.execPath, ["-e", code], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });
  return watchProcess(name, child, 0, env);
};

test("until timeout on a still-running server reports running state, last 100 lines of stdout and stderr, and redacts secrets", async (t) => {
  const dbPass = ["pg", "pass", "9".repeat(12)].join("_");
  const dbUrl = `postgres://agentrun:${dbPass}@db.example.test:5432/agentrun`;
  const apiKey = ["ph", "test", "k".repeat(24)].join("_");
  const bearer = ["sk", "ant", "api03", "a".repeat(32)].join("-");
  const server = spawnScript(
    t,
    "a",
    `
      for (let i = 1; i <= 120; i++) {
        console.log("out-line-" + i + (i === 120 ? " url=" + process.env.AGENTRUN_STORE_URL + " token=" + process.env.AGENTRUN_TOKEN : ""));
        console.error("err-line-" + i + (i === 120 ? " key=" + process.env.PHONE_HARNESS_API_KEY + " auth=Bearer " + ${JSON.stringify(bearer)} : ""));
      }
      setInterval(() => {}, 60_000);
    `,
    { AGENTRUN_STORE_URL: dbUrl, AGENTRUN_TOKEN: TOKEN, PHONE_HARNESS_API_KEY: apiKey },
  );
  await until("script wrote all 120 lines", () => server.out.length >= 120 && server.stderr.length >= 120, 30_000);

  let caught;
  try {
    await until("server a serving", () => false, { ms: 100, server });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, "until timed out");
  const msg = caught.message;
  assert.match(msg, /timed out waiting for server a serving/);
  assert.match(msg, /process a: still running \(pid \d+\)/);
  assert.match(msg, /--- stdout \(last 100 of 120 lines\) ---/);
  assert.match(msg, /--- stderr \(last 100 of 120 lines\) ---/);
  assert.ok(!msg.includes("out-line-1\n") && !msg.includes("out-line-20\n"), "older stdout lines before the last 100 are omitted");
  assert.ok(msg.includes("out-line-21\n") && msg.includes("out-line-120 "), "last 100 stdout lines are included");
  assert.ok(!msg.includes("err-line-1\n") && !msg.includes("err-line-20\n"), "older stderr lines before the last 100 are omitted");
  assert.ok(msg.includes("err-line-21\n") && msg.includes("err-line-120 "), "last 100 stderr lines are included");
  for (const secret of [dbUrl, dbPass, TOKEN, apiKey, bearer]) {
    assert.ok(!msg.includes(secret), `secret redacted from timeout output`);
  }
  assert.match(msg, /\[redacted\]/);
});

test("until timeout on a server that exited with a code reports the exit code and its output", async (t) => {
  const server = spawnScript(t, "b", `console.log("starting on port"); console.error("Error: listen EADDRINUSE"); process.exit(1);`);
  assert.equal(await server.exited, 1);
  await until("script lines arrived", () => server.out.length >= 1 && server.stderr.length >= 1, 30_000);

  let caught;
  try {
    await until("server b serving", () => false, { ms: 100, server });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, "until timed out");
  assert.match(caught.message, /timed out waiting for server b serving/);
  assert.match(caught.message, /process b: exited with code 1/);
  assert.match(caught.message, /starting on port/);
  assert.match(caught.message, /Error: listen EADDRINUSE/);
});

test("until timeout on a server killed by a signal reports the signal and its output", async (t) => {
  const server = spawnScript(t, "c", `console.log("booting"); console.error("waiting"); setInterval(() => {}, 60_000);`);
  await until("script started", () => server.out.length >= 1 && server.stderr.length >= 1, 30_000);
  server.child.kill("SIGKILL");
  await server.exited;

  let caught;
  try {
    await until("server c serving", () => false, { ms: 100, server });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, "until timed out");
  assert.match(caught.message, /timed out waiting for server c serving/);
  assert.match(caught.message, /process c: exited on signal SIGKILL/);
  assert.match(caught.message, /booting/);
  assert.match(caught.message, /waiting/);
});
