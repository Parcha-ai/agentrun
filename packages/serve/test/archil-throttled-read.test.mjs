// GREP-3YE: Archil throttles a run's disk (503 SlowDown) while a viewer polls the run's files. That is the provider's
// wait, not a fault of this server: GET /v2/runs/{run_id}/files and /files/{path} answer unavailable (503, retryable,
// with retry_after_ms) in serve's words, Archil's own go to the server's log, and no Sentry issue is filed. A failure
// that is not the provider's wait still answers 500 and files one.
// Its own file: the Sentry client is made once per process (sentry.ts clientOf), at the first fault, for the DSN then set.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";
import { until } from "./runner-support.mjs";
import { serve, withEnv } from "./support.mjs";

const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { answerOf, logged } = await import("../dist/agents.js");
const { archilWorkspace, runKey, WorkspaceError } = await import("../dist/workspace/index.js");

// A dummy key, joined apart so the source holds no DSN: never a project's.
const KEY = ["dummy", "dsn", "key", "0000"].join("");
const ENV_NAMES = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS", "OTEL_RESOURCE_ATTRIBUTES", "OTEL_SERVICE_NAME", "OTEL_SDK_DISABLED", "OTEL_LOGS_EXPORTER", "SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE", "ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"];
const DISK = "dsk-0000000000000fa0";

/** A Sentry on loopback: the events of every envelope, as they arrive. */
async function fakeSentry(t) {
  const bodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url.startsWith("/api/42/envelope/")) bodies.push(Buffer.concat(chunks).toString());
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const events = () =>
    bodies.flatMap((body) => {
      const lines = body.split("\n").filter(Boolean).slice(1);
      const out = [];
      for (let i = 0; i + 1 < lines.length; i += 2) if (JSON.parse(lines[i]).type === "event") out.push(JSON.parse(lines[i + 1]));
      return out;
    });
  return { events, dsn: `http://${KEY}@127.0.0.1:${server.address().port}/42` };
}

const slowDown = () => new FakeDiskError(503, "SlowDown", "Please reduce your request rate.");

/** A fake disk whose reads fail with what `fault(op)` gives, when it gives one: op "listPage" a listing, "getRange" a
 *  file's bytes. */
class FailingDisk extends FakeArchilDisk {
  fault = () => undefined;
  #meet(op) {
    const error = this.fault(op);
    if (error) throw error;
  }
  async listPage(...args) { this.#meet("listPage"); return super.listPage(...args); }
  async getRange(...args) { this.#meet("getRange"); return super.getRange(...args); }
}

test("a run's files on a disk Archil throttles answer unavailable (503, retryable) and file no Sentry issue; another failure is still a 500 with one", { timeout: 120_000 }, async (t) => {
  const sentry = await fakeSentry(t);
  withEnv(t, { SENTRY_DSN: sentry.dsn, SENTRY_ENVIRONMENT: "development", OTEL_SERVICE_NAME: "agentrun-server", ARCHIL_API_KEY: "fake-test-key" }, ENV_NAMES);
  const said = [];
  const write = process.stderr.write;
  t.mock.method(process.stderr, "write", function (line, ...rest) {
    said.push(String(line));
    return write.call(process.stderr, line, ...rest);
  });
  const disk = new FailingDisk();
  const { api, store } = await serve(t, { runner: false, archilControl: { makeDisk: () => disk } });
  const started = await api("POST", "/runs", { external: { source: "host", kind: "expert", id: "reader", version: 1 }, definition: { name: "Reader", description: "Reads.", instructions: "Answer.", skills: [], tools: [] }, input: { content: "hi" } });
  assert.ok(started.status < 300, JSON.stringify(started.body));
  const { run_id: runId } = started.body;
  const { agentId } = await store.runs.get(runId);
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.archil.example" });
  await storeAgentDisk(store, agentId, { diskId: DISK });
  const root = runKey(agentId, runId);
  disk.files.set(`${root}/report.md`, Buffer.from("# Report\n"));
  const list = `/runs/${runId}/files`;
  const read = `${list}/report.md`;

  assert.deepEqual((await api("GET", list)).body.files.map((file) => file.path), ["report.md"]);

  // Throttled at every call, then at a file's bytes alone, its listing answered.
  for (const [path, failing] of [[list, ["listPage", "getRange"]], [read, ["listPage", "getRange"]], [read, ["getRange"]]]) {
    disk.fault = (op) => (failing.includes(op) ? slowDown() : undefined);
    const answer = await api("GET", path);
    assert.equal(answer.status, 503, `${path}: ${JSON.stringify(answer.body)}`);
    const { code, retryable, retry_after_ms, message } = answer.body.error;
    assert.deepEqual({ code, retryable, retry: retry_after_ms > 0 }, { code: "unavailable", retryable: true, retry: true });
    assert.match(message, /Archil answered with an error \(HTTP 503\)/);
    assert.doesNotMatch(message, /SlowDown|reduce your request rate/, "Archil's own words are the log's");
  }
  assert.ok(said.some((line) => line.includes(runId) && line.includes("SlowDown")), "the log has Archil's own words");

  // Once Archil answers again, so do the files; one not there is still 404.
  disk.fault = () => undefined;
  assert.equal((await api("GET", read)).status, 200);
  assert.equal((await api("GET", `${list}/missing.md`)).status, 404);

  // A failure that waiting does not mend (Archil refuses the account key) is this server's to fix: 500, and an issue.
  disk.fault = () => new FakeDiskError(403, "AccessDenied", "Access Denied");
  assert.equal((await api("GET", list)).status, 500);
  // Faults reach Sentry in order: once this one did, one a throttled read had filed would have too.
  const events = await until(() => (sentry.events().length ? sentry.events() : undefined), "the refused key's issue reached Sentry", 20_000);
  const filed = events.map((event) => event.exception.values[0].value);
  assert.equal(filed.length, 1, JSON.stringify(filed));
  assert.doesNotMatch(filed[0], /HTTP 503/);
});

test("which disk failures are a wait: a 429, a 5xx, no answer or a call given up on at its time; never a 501, a refused key, or an append that may have landed", async () => {
  const failsWith = async (error, call = (workspace) => workspace.stat("a.txt")) => {
    const disk = new FakeArchilDisk();
    for (const op of ["listPage", "appendObject"]) disk[op] = async () => { throw error; };
    return call(archilWorkspace(disk, "agents/a/runs/r/work", { tell: { runId: "r", log: () => {} } })).then(() => assert.fail("it fails"), (thrown) => thrown);
  };
  const noAnswer = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  for (const error of [new FakeDiskError(429, "TooManyRequests", "slow"), new FakeDiskError(500, "InternalError", "oops"), slowDown(), noAnswer, new DOMException("The operation was aborted due to timeout", "TimeoutError")]) {
    const thrown = await failsWith(error);
    assert.ok(thrown instanceof WorkspaceError);
    assert.equal(answerOf(thrown).status, 503, error.message);
    assert.equal(logged(thrown), false, error.message);
  }
  for (const thrown of [
    await failsWith(new FakeDiskError(501, "NotImplemented", "Not Implemented")),
    await failsWith(new FakeDiskError(403, "AccessDenied", "Access Denied")),
    await failsWith(slowDown(), (workspace) => workspace.append("a.txt", "x")),
    new WorkspaceError("UNAVAILABLE", "this machine's own disk", { cause: Object.assign(new Error("i/o error"), { code: "EIO" }) }),
  ]) {
    assert.equal(answerOf(thrown).status, 500, thrown.message);
    assert.equal(logged(thrown), true, thrown.message);
  }
});
