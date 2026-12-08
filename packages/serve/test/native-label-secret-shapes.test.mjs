import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Observations } from "../dist/observation/observer.js";
import { POSITIVES } from "./scrub-positives.mjs";

const positives = new Map(POSITIVES.map(({ id, text }) => [id, text]));
const samples = [
  ["sk-key", positives.get("sk-key")],
  ["github-token", positives.get("github-token")],
  ["aws-access-key", positives.get("aws-access-key")],
  ["jwt", positives.get("jwt")],
  ["google-api-key", positives.get("google-api-key")],
  ["slack-token", positives.get("slack-token")],
  ["webhook-secret", positives.get("webhook-secret")],
  ["agentrun-api-key", positives.get("agentrun-api-key")],
  ["private-key-block", positives.get("private-key-block")],
  ["url-password", positives.get("url-password")],
  ["url-credential", positives.get("url-credential")],
  ["bearer-token", positives.get("bearer-token")],
  ["github-fine-grained-token", `token is github_pat_${"F7n2kQ".repeat(10)}`],
  ["npm-token", positives.get("secretlint")],
  ["huggingface-token", `token hf_${"Ab7".repeat(10)}`],
  ["digitalocean-token", `token dop_v1_${"a7".repeat(32)}`],
  ["pypi-token", `token pypi-AgEIcHlwaS5vcmc${"Ab7_".repeat(8)}`],
  ["sendgrid-key", `token SG.${"Ab7_".repeat(5)}Ab.${"Cd8_".repeat(10)}Cde`],
  ["slack-app-token", `token xapp-${"Ab7-".repeat(10)}`],
  ["aws-secret-access-key", `AWS_SECRET_ACCESS_KEY=${"Ab7/".repeat(10)}`],
  ["quoted-credential-assignment", `api_key = "${"Ab7_".repeat(8)}"`],
  ["http-url-password", `open https://user:${"Ab7".repeat(5)}@example.test/path`],
];
assert.equal(samples.length, 22);
assert.ok(samples.every(([, value]) => typeof value === "string"));

// Contextual assignment rules are not portable format rows. They stay controls instead of widening a metadata guard.
const contextual = new Set(["aws-secret-access-key", "quoted-credential-assignment"]);
const formats = samples.filter(([id]) => !contextual.has(id));

async function serveResults(field) {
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
    selections: [{ source_id: "example", harness: "codex", mode: "harness", external_session_id: null, include_future_sessions: true }],
  });
  const rejected = new Set();
  for (const [id, value] of samples) {
    try {
      await observer.events(connector.id, credential, { selections_revision: 1, events: [{
        event_id: randomUUID(), source_id: "example", external_session_id: id, sequence: 1,
        type: "session_observed", occurred_at: new Date().toISOString(),
        metadata: { harness: "codex", activity: "idle", [field]: value },
      }] });
    } catch (error) {
      assert.equal(error.code, "connector_invalid");
      rejected.add(id);
    }
  }
  return rejected;
}

function connectorResults(project) {
  const source = fileURLToPath(new URL("../../../connector/src/", import.meta.url));
  return new Set(JSON.parse(execFileSync("python3", ["-IB", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
from agentrun_connector.session_labels import label
json.dump([name for name, value in json.load(sys.stdin) if label(value, project=${project ? "True" : "False"}) is None], sys.stdout)
`, source], { input: JSON.stringify(samples), encoding: "utf8" })));
}

function assertFormats(rejected, reader) {
  const missed = formats.map(([id]) => id).filter((id) => !rejected.has(id));
  assert.deepEqual(missed, [], `${reader} protects every portable credential format; missed ${missed.join(", ")}`);
  for (const id of contextual) assert.equal(rejected.has(id), false, `${reader} does not turn a contextual release rule into a label heuristic: ${id}`);
}

test("native label readers share the portable credential-format boundary", async () => {
  assertFormats(await serveResults("display_name"), "Serve display name");
  assertFormats(await serveResults("project_name"), "Serve project name");
  assertFormats(connectorResults(false), "connector title");
  assertFormats(connectorResults(true), "connector project name");
});
