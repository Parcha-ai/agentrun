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
  ["http-url-password", ["open https", "://user:", "Ab7".repeat(5), "@example.test/path"].join("")],
];
assert.equal(samples.length, 22);
assert.ok(samples.every(([, value]) => typeof value === "string"));

// Contextual assignment rules are not portable format rows. They stay controls instead of widening a metadata guard.
const contextual = new Set(["aws-secret-access-key", "quoted-credential-assignment"]);
const word = (length) => "a7P3k1wQ9gY8u6V0".repeat(Math.ceil(length / 16)).slice(0, length);
const hex = (length) => "0123456789abcdef".repeat(Math.ceil(length / 16)).slice(0, length);
const variants = (family, prefixes, body) => prefixes.map((prefix, index) => [`expanded ${family}-${index + 1}`, prefix + body]);
const json64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const expanded = [
  ["expanded huggingface-token", `hf_${word(36)}`],
  ...variants("digitalocean-token", ["dop_v1_", "doo_v1_", "dor_v1_"], hex(64)),
  ["expanded pypi-token", `pypi-${"AgEIcHlwaS5vcmc"}${word(48)}`],
  ["expanded sendgrid-key", `SG.${word(22)}.${word(43)}`],
  ...variants("stripe-key", ["sk_live_", "rk_live_", "sk_test_", "rk_test_"], word(32)),
  ["expanded gitlab-token", `glpat-${word(24)}`], ["expanded npm-token", `npm_${word(36)}`],
  ["expanded linear-token", `lin_api_${word(40)}`], ["expanded groq-key", `gsk_${word(52)}`],
  ["expanded tailscale-key", `tskey-auth-${word(12)}-${word(24)}`],
  ["expanded notion-token", `ntn_${"12345678901"}${word(35)}`],
  ["expanded onepassword-token", `ops_${json64({ example: "x".repeat(68) })}`],
  ["expanded vault-service-token", `hvs.${word(96)}`], ["expanded vault-batch-token", `hvb.${word(146)}`],
  ["expanded vault-recovery-token", `hvr.${word(96)}`],
  ...variants("vercel-token", ["vcp_", "vci_", "vca_", "vcr_", "vck_"], word(32)),
  ["expanded databricks-token", `dapi${hex(32)}`], ["expanded databricks-token-with-index", `dapi${hex(32)}-2`],
  ["expanded figma-token", `figd_${word(40)}`],
  ...variants("shopify-token", ["shppa_", "shpca_", "shpat_", "shpss_"], word(32)),
  ["expanded grafana-cloud-token", `glc_${word(40)}`], ["expanded grafana-service-token", `glsa_${word(32)}_${hex(8)}`],
  ["expanded sentry-organization-token", `sntrys_${json64({ iat: 0, org: "fixture" })}_${word(43)}`],
  ...variants("sentry-user-token", ["sntryu_", "sntrya_"], hex(64)),
  ...variants("doppler-token", ["dp.pt.", "dp.st.", "dp.sa.", "dp.said.", "dp.ct.", "dp.scim.", "dp.audit."], word(42)),
  ["expanded doppler-config-token", `dp.st.fixture.${word(42)}`],
  ...variants("supabase-access-token", ["sbp_", "sbp_oauth_", "sbp_v0_"], hex(40)),
  ["expanded supabase-secret-key", `sb_secret_${word(22)}_${word(8)}`], ["expanded replicate-token", `r8_${word(37)}`],
  ["expanded rubygems-token", `rubygems_${hex(48)}`], ["expanded postman-key", `PMAK-${hex(24)}-${hex(34)}`],
  ["expanded age-key", `AGE-SECRET-KEY-1${"QZRY9X8G".repeat(8).slice(0, 58)}`],
];
const formats = [...samples.filter(([id]) => !contextual.has(id)), ...expanded];
const allSamples = [...samples, ...expanded];

async function serveResults(field, rows = allSamples) {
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
  for (const [index, [id, value]] of rows.entries()) {
    try {
      await observer.events(connector.id, credential, { selections_revision: 1, events: [{
        event_id: randomUUID(), source_id: "example", external_session_id: `fixture-${index}`, sequence: 1,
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

function connectorResults(project, rows = allSamples) {
  const source = fileURLToPath(new URL("../../../connector/src/", import.meta.url));
  return new Set(JSON.parse(execFileSync("python3", ["-IB", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
from agentrun_connector.session_labels import label
json.dump([name for name, value in json.load(sys.stdin) if label(value, project=${project ? "True" : "False"}) is None], sys.stdout)
`, source], { input: JSON.stringify(rows), encoding: "utf8" })));
}

function assertFormats(rejected, reader, project = false) {
  const missed = formats.map(([id]) => id).filter((id) => !rejected.has(id));
  assert.deepEqual(missed, [], `${reader} protects every portable credential format; missed ${missed.join(", ")}`);
  assert.equal(rejected.has("aws-secret-access-key"), project, `${reader} keeps the slash rule independent of contextual credential assignments`);
  assert.equal(rejected.has("quoted-credential-assignment"), false, `${reader} does not turn a contextual release rule into a label heuristic`);
}

test("native label readers share the portable credential-format boundary", async () => {
  assertFormats(await serveResults("display_name"), "Serve display name");
  assertFormats(await serveResults("project_name"), "Serve project name", true);
  assertFormats(connectorResults(false), "connector title");
  assertFormats(connectorResults(true), "connector project name", true);
});

test("native label readers share format starts and named-format boundaries", async () => {
  const secret = "A7b9".repeat(8);
  const rejected = [
    ["unicode-before-legacy", `İ Bearer private-token`],
    ["url-credential-without-url", `Review ?token=${secret}`],
    ["armored-private-key", "-----BEGIN PGP PRIVATE KEY BLOCK-----"],
    ["underscore-before-sk", `_sk-${secret}`],
  ];
  const ordinary = [
    ["word-before-format", `myhf_${secret}`],
    ["short-url-credential", "Review ?token=short"],
    ["private-key-words", "Review PGP PRIVATE KEY handling"],
  ];
  const rows = [...rejected, ...ordinary];
  for (const [field, project] of [["display_name", false], ["project_name", true]]) {
    const serve = await serveResults(field, rows);
    const connector = connectorResults(project, rows);
    for (const [id] of rejected) {
      assert.equal(serve.has(id), true, `Serve rejects ${id}`);
      assert.equal(connector.has(id), true, `connector rejects ${id}`);
    }
    for (const [id] of ordinary) {
      assert.equal(serve.has(id), false, `Serve keeps ${id}`);
      assert.equal(connector.has(id), false, `connector keeps ${id}`);
    }
  }
});
