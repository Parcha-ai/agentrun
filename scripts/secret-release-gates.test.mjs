import assert from "node:assert/strict";
import test from "node:test";
import { assertNoCredential } from "../apps/console/credential-gate.mjs";
import { assertArchiveContent, scanSourceContent } from "./release-content-checks.mjs";

const word = (length) => "a7P3k1wQ9gY8u6V0".repeat(Math.ceil(length / 16)).slice(0, length);
const hex = (length) => "0123456789abcdef".repeat(Math.ceil(length / 16)).slice(0, length);
const github = `ghp_${word(36)}`;
const samples = [
  ["sk-key", `sk-${word(48)}`],
  ["github-token", github],
  ["aws-access-key", `AKIA${"Q7X2".repeat(4)}`],
  ["jwt", `eyJ${word(16)}.eyJ${word(16)}.${word(32)}`],
  ["google-api-key", `AIza${word(35)}`],
  ["slack-token", `xoxb-${word(30)}`],
  ["webhook-secret", `whsec_${word(36)}`],
  ["agentrun-api-key", `ar_key_${word(43)}`],
  ["private-key-block", `-----BEGIN OPENSSH PRIVATE KEY-----\n${word(96)}\n-----END OPENSSH PRIVATE KEY-----`],
  ["url-password", `postgres://fixture:${word(16)}@db.example.invalid/example`],
  ["url-credential", `https://api.example.invalid/?api_key=${word(24)}`],
  ["bearer-token", `Bearer ${word(32)}`],
  ["github-fine-grained-token", `github_pat_${word(60)}`],
  ["npm-token", `npm_${word(36)}`],
  ["huggingface-token", `hf_${word(36)}`],
  ["digitalocean-token", `dop_v1_${hex(64)}`],
  ["pypi-token", `pypi-AgEIcHlwaS5vcmc${word(48)}`],
  ["sendgrid-key", `SG.${word(22)}.${word(43)}`],
  ["slack-app-token", `xapp-${word(30)}`],
  ["aws-secret-access-key", `aws_secret_access_key = "${word(40)}"`],
  ["quoted-credential-assignment", `api_key = "${word(32)}"`],
  ["http-url-password", `https://fixture:${word(16)}@example.invalid/api`],
];

const gates = {
  source: (text) => scanSourceContent("packages/example/src/index.js", text).findings.length > 0,
  archive: (text) => {
    try {
      assertArchiveContent(text, "package/dist/index.js");
      return false;
    } catch {
      return true;
    }
  },
  console: (text) => {
    try {
      assertNoCredential(text, "assets/example.js");
      return false;
    } catch {
      return true;
    }
  },
};

for (const [gate, rejects] of Object.entries(gates)) {
  test(`release credential gates: ${gate} rejects every supported format`, () => {
    assert.deepEqual(samples.filter(([, text]) => !rejects(text)).map(([id]) => id), []);
  });
}

test("release credential gates accept ordinary text", () => {
  const text = "const title = 'Example session';";
  assert.deepEqual(scanSourceContent("packages/example/src/index.js", text).findings, []);
  assert.doesNotThrow(() => assertArchiveContent(text, "package/dist/index.js"));
  assert.doesNotThrow(() => assertNoCredential(text, "assets/example.js"));
});
