import assert from "node:assert/strict";
import test from "node:test";
import { assertNoCredential } from "../apps/console/credential-gate.mjs";
import { CREDENTIAL_FAMILIES, credentialMatches } from "./credential-shapes.mjs";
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
  source: (text, families) => scanSourceContent("packages/example/src/index.js", text, families).findings.length > 0,
  archive: (text, families) => {
    try {
      assertArchiveContent(text, "package/dist/index.js", families);
      return false;
    } catch {
      return true;
    }
  },
  console: (text, families) => {
    try {
      assertNoCredential(text, "assets/example.js", families);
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

const mutation = {
  source: "google-api-key",
  archive: "npm-token",
  console: "sendgrid-key",
};

test("release credential gates name only the family when a boundary loses it", () => {
  for (const [gate, id] of Object.entries(mutation)) {
    const value = samples.find(([sample]) => sample === id)?.[1];
    assert.ok(value, id);
    const without = CREDENTIAL_FAMILIES.filter((family) => family.id !== id);
    assert.equal(gates[gate](value, without), false, `${gate} mutant must miss ${id}`);
    if (gate === "source") {
      const finding = scanSourceContent("packages/example/src/index.js", value).findings[0];
      assert.equal(finding.rule, id);
      assert.ok(!JSON.stringify(finding).includes(value));
    } else {
      const check = gate === "archive"
        ? () => assertArchiveContent(value, "package/dist/index.js")
        : () => assertNoCredential(value, "assets/example.js");
      assert.throws(check, (error) => error.message.includes(id) && !error.message.includes(value));
    }
  }
});

test("release credential gates accept ordinary text", () => {
  const text = "const title = 'Example session';";
  assert.deepEqual(scanSourceContent("packages/example/src/index.js", text).findings, []);
  assert.doesNotThrow(() => assertArchiveContent(text, "package/dist/index.js"));
  assert.doesNotThrow(() => assertNoCredential(text, "assets/example.js"));
});

test("console minification does not turn an ordinary password label into a credential", () => {
  const text = '"Password":"App password"';
  assert.doesNotThrow(() => assertNoCredential(text, "assets/example.js"));
  const broad = CREDENTIAL_FAMILIES.map((family) => family.id === "quoted-credential-assignment"
    ? { ...family, pattern: family.sourcePattern, flags: family.sourceFlags }
    : family);
  assert.throws(() => assertNoCredential(text, "assets/example.js", broad), /quoted-credential-assignment/);
});

test("the source gate keeps its bearer coverage", () => {
  for (const text of [
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyzABCDEF",
    "Authorization: Bearer    abcdefghijklmnopqrstuvwxyzABCDEF",
  ]) {
    assert.equal(gates.source(text), true);
  }
});

test("release gates keep URL passwords containing an apostrophe", () => {
  const text = "https://user:pa'ssword@example.invalid/api";
  assert.equal(gates.source(text), true);
  assert.equal(gates.archive(text), true);
});

test("a failed JWT run is read once", () => {
  const raw = "eyJ".repeat(4_000);
  let sliced = 0;
  const text = new Proxy({}, {
    get(_target, key) {
      if (key === "length") return raw.length;
      if (key === "indexOf") return raw.indexOf.bind(raw);
      if (key === "slice") return (from, to) => {
        sliced += (to ?? raw.length) - from;
        return raw.slice(from, to);
      };
      return raw[key];
    },
  });
  const jwt = CREDENTIAL_FAMILIES.filter(({ id }) => id === "jwt");
  assert.deepEqual(credentialMatches(text, jwt), []);
  assert.ok(sliced <= raw.length * 2, `${sliced} characters sliced for ${raw.length} characters`);
});
