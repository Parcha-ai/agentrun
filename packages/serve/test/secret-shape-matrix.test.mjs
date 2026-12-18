import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertNoCredential } from "../../../apps/console/credential-gate.mjs";
import { assertArchiveContent, scanSourceContent } from "../../../scripts/release-content-checks.mjs";
import { planImport, runImport } from "../dist/import.js";
import { redactedAnswer, redactedCall } from "../dist/key-refusal.js";
import { unstorable } from "../dist/learn/check.js";
import { redactSecrets } from "../dist/redact/secrets.js";
import { Observations } from "../dist/observation/observer.js";
import { scrub } from "../dist/secret-cut.js";
import { claudeSession } from "./fixtures/import-sessions.mjs";
import { GHP, POSITIVES } from "./scrub-positives.mjs";

// The fixture module assembles synthetic samples from fragments at run time.
const formats = [
  "sk-key",
  "github-token",
  "github-fine-grained-token",
  "aws-access-key",
  "jwt",
  "google-api-key",
  "slack-token",
  "webhook-secret",
  "agentrun-api-key",
  "private-key-block",
  "url-password",
  "url-credential",
  "bearer-token",
];
const samples = new Map(POSITIVES.map((sample) => [sample.id, sample]));
const fineGrained = `github_pat_${"F7n2kQ".repeat(10)}`;
samples.set("github-fine-grained-token", {
  text: `token is ${fineGrained}.`,
  gone: [fineGrained],
});

const checks = {
  redaction: ({ text, gone }) => removed(redactSecrets(text, []), gone),
  answer: ({ text, gone }) => removed(redactedAnswer(text, []), gone),
  call: ({ text, gone }) => removed(redactedCall(text, [], 200), gone),
  learning: ({ text }) => unstorable([{
    path: "workflows/example/README.md",
    status: "added",
    mode: "100644",
    bytes: Buffer.from(text),
  }]).some(({ rule }) => rule === "secret_shape"),
  share: async ({ text, gone }) => {
    const result = await scrub(text, { mode: "cut", held: [] });
    return result.ok && removed(result.text, gone);
  },
};

function removed(text, parts) {
  return parts.every((part) => !text.includes(part));
}

for (const format of formats) {
  for (const [surface, detects] of Object.entries(checks)) {
    test(`supported secret format: ${format} on ${surface}`, async () => {
      const sample = samples.get(format);
      assert.ok(sample, "the format has a synthetic fixture");
      assert.equal(await detects(sample), true, `${surface} protects ${format}`);
    });
  }
}

test("a supported token is removed before an imported run reaches the store", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "secret-shape-matrix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(home, "example");
  await mkdir(project, { recursive: true });
  claudeSession(home, project, 1, { output: `remote: ${GHP}` });

  const agents = new Map();
  const runs = [];
  const store = {
    agents: {
      async get(id) { return agents.get(id)?.agent; },
      async revisions(id) { return agents.get(id)?.revisions ?? []; },
      async create(agent, revision) { agents.set(agent.id, { agent, revisions: [revision] }); },
    },
    runs: { async list() { return []; } },
    async importRun(run) { runs.push(run); },
  };
  const options = { home, env: { PATH: "/usr/bin" }, temp: join(root, "tmp") };
  const report = await runImport(store, await planImport(options), options);
  assert.equal(runs.length, 1);
  assert.equal(report.secretsRemoved, 1);
  assert.equal(runs[0].metrics.secrets, 1);
  assert.equal(removed(JSON.stringify(runs), [GHP]), true, "the imported run contains no token");
});

test("observation labels accept ordinary titles and reject a supported token", async () => {
  const settings = new Map();
  const observer = new Observations({ settings: {
    async get(key) { return settings.get(key); },
    async putIfAbsent(key, value) {
      if (!settings.has(key)) settings.set(key, value);
      return settings.get(key);
    },
    async replaceIf(key, previous, next) {
      if (settings.get(key) !== previous) return false;
      settings.set(key, next);
      return true;
    },
  } });
  const { connector, credential } = await observer.register({
    workspace_id: "local",
    installation_id: randomUUID(),
    operation_id: randomUUID(),
    display_name: "Example connector",
    cli_version: "1.0.0",
    adapters: [{ harness: "codex", adapter_version: "1", activity: "lifecycle" }],
    selections: [{
      source_id: "example",
      harness: "codex",
      mode: "harness",
      external_session_id: null,
      include_future_sessions: true,
    }],
  });
  const event = {
    event_id: randomUUID(),
    source_id: "example",
    external_session_id: "one",
    sequence: 1,
    type: "session_observed",
    occurred_at: new Date().toISOString(),
    metadata: { harness: "codex", activity: "idle", display_name: "Example session" },
  };
  const send = (row) => observer.events(connector.id, credential, { selections_revision: 1, events: [row] });
  assert.deepEqual((await send(event)).accepted_event_ids, [event.event_id]);
  await assert.rejects(send({
    ...event,
    event_id: randomUUID(),
    sequence: 2,
    metadata: { ...event.metadata, display_name: GHP },
  }), { status: 422, code: "connector_invalid" });
});

test("connector labels accept ordinary titles and reject a supported token", () => {
  const connector = fileURLToPath(new URL("../../../connector/src/", import.meta.url));
  const output = execFileSync("python3", ["-IB", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
from agentrun_connector.session_labels import label
json.dump([label(title) for title in json.load(sys.stdin)], sys.stdout)
`, connector], { input: JSON.stringify(["Example session", GHP]), encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), ["Example session", null]);
});

const gateExample = "const title = 'Example session';";
const gateToken = samples.get("github-token").text;

test("source export flags a supported token in source text", () => {
  const file = "packages/example/src/index.js";
  assert.deepEqual(scanSourceContent(file, gateExample).findings, []);
  assert.deepEqual(scanSourceContent(file, gateToken).findings.map(({ rule }) => rule), ["github-token"]);
});

test("archive verification rejects a supported token in packed text", () => {
  const file = "package/dist/index.js";
  assert.doesNotThrow(() => assertArchiveContent(gateExample, file));
  assert.throws(() => assertArchiveContent(gateToken, file), {
    message: /^github-token found in .*; content omitted$/,
  });
});

test("the console release gate rejects a supported token in an asset", () => {
  const asset = "assets/example.js";
  assert.doesNotThrow(() => assertNoCredential(gateExample, asset));
  assert.throws(() => assertNoCredential(gateToken, asset), {
    message: /credential-shaped/,
  });
});
