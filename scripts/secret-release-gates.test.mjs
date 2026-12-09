import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
  ["private-key-block", ["-----", "BEGIN OPENSSH PRIVATE KEY-----\n", word(96), "\n-----END OPENSSH PRIVATE KEY-----"].join("")],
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
  ["quoted-credential-assignment", ["api", "_key = \"", word(32), "\""].join("")],
  ["http-url-password", ["https://fixture:", word(16), "@example.invalid/api"].join("")],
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

const offPilot = {
  source: new Set(),
  archive: new Set(["url-password"]),
  console: new Set(["slack-app-token"]),
};

for (const [gate, rejects] of Object.entries(gates)) {
  test(`release credential gates: ${gate} rejects every enabled pilot format`, () => {
    assert.deepEqual(samples.filter(([, text]) => rejects(text)).map(([id]) => id), samples.filter(([id]) => !offPilot[gate].has(id)).map(([id]) => id));
  });
}

test("the source gate rejects URL passwords beyond HTTP", () => {
  for (const [scheme, password] of [
    ["postgresql", word(16)],
    ["redis", word(16)],
    ["ssh", word(16)],
    ["mongodb+srv", word(16)],
    ["postgresql", ["pa", "$", "$", "word"].join("")],
  ]) {
    const fixture = [scheme, "://fixture:", password, "@db.example.invalid/example"].join("");
    assert.equal(gates.source(fixture), true, `${scheme} URL password`);
  }
});

test("the source gate rejects a password-only Redis URL", () => {
  const fixture = ["redis", "://:", word(16), "@cache.example.invalid/0"].join("");
  assert.equal(gates.source(fixture), true);
});

test("the source URL gate leaves templates and bracketed hosts", () => {
  for (const fixture of [
    ["postgresql", "://${user}:${password}@${host}/example"].join(""),
    ["wss", "://[::1]:8443;x@host"].join(""),
  ]) assert.equal(gates.source(fixture), false, fixture);
});

const pairs = (rows) => Object.fromEntries(rows);
const mainPatterns = {
  source: pairs([["aws-access-key", "8e05eed96711085aed2ec343d90f38baf1a65036f639a57c171c3843d947d627"], ["private-key-block", "4419c51291898dbed19dd2199d8f9534676426e86d85fd1ea816d5d6489dde32"], ["github-token", "1346727e53f5a261df702df1f78b1cdb04a2b696e6728919276712696cf981eb"], ["sk-key", "797fb01be4350d88a0192d78294708508a290d7790513daf6ddc04e3ca259548"], ["url-password", "525c03888351b613ec68f91002482f4331ff93bbdab8591d4b270c5d4e53ffac"], ["bearer-token", "a457d4c610b177eede51dec8566b078c5aa359cba822b52ef8ab0ea4ea29e3a9"], ["quoted-credential-assignment", "9591d6c379c6b152ab26a0594abf1cdd2030a56b8fd21308194e0ca5aab8e2d6"]]),
  archive: pairs([["private-key-block", "4419c51291898dbed19dd2199d8f9534676426e86d85fd1ea816d5d6489dde32"], ["github-token", "1346727e53f5a261df702df1f78b1cdb04a2b696e6728919276712696cf981eb"], ["sk-key", "797fb01be4350d88a0192d78294708508a290d7790513daf6ddc04e3ca259548"], ["url-password", "d2f9e298ec7427e80c41f2256f50e69c5d6e6223a1b9b405d56f799e2951e1f7"], ["quoted-credential-assignment", "f2c9b260e01bf0e4e5941949955a5ce0adee25c126e163f9fe02322c130b6a58"]]),
  console: pairs([["private-key-block", "af745cd37ffe22948259043c8072d4e1a9e81eb7d02290eb35ad5231a3144e87"], ["github-token", "2c8556fa4d64749834c935c1a760789d7472ecf0b39df84f0ec518dc2860392c"], ["sk-key", "61c8da356a99b4418e9015d6c2a9298c2d63c1cb9c693e99b191c314144acb9d"], ["slack-token", "4f5a8ca92d1f1ed9f402e537744132f717cb3708514593edf95553ac6a1b928c"], ["aws-access-key", "8e05eed96711085aed2ec343d90f38baf1a65036f639a57c171c3843d947d627"], ["jwt", "1931d70b520a768652edea45a20a02141e4a653284b16cc1caafd41818d48d9d"], ["url-password", "a7cba644a8078530e5a0127cd451b7398c0f6bb745b431d9cbe5e917f0b4e831"]]),
};

const assertMainPatterns = (families) => {
  for (const [boundary, patterns] of Object.entries(mainPatterns)) {
    for (const [id, digest] of Object.entries(patterns)) {
      const kept = families.some((row) => row.id === id && row.release?.[boundary]?.pattern && createHash("sha256").update(`${row.release[boundary].pattern}\0${row.release[boundary].flags}`).digest("hex") === digest);
      assert.ok(kept, `${boundary} lost main's ${id} pattern`);
    }
  }
};

test("every release pattern enforced on main stays exact", () => {
  assertMainPatterns(CREDENTIAL_FAMILIES);
  for (const boundary of Object.keys(mainPatterns)) {
    const id = Object.keys(mainPatterns[boundary])[0];
    const mutant = CREDENTIAL_FAMILIES.map((row) => row.id === id ? { ...row, release: { ...row.release, [boundary]: { off: "mutant" } } } : row);
    assert.throws(() => assertMainPatterns(mutant), new RegExp(`${boundary} lost main's ${id} pattern`));
  }
});

const mutation = {
  source: "agentrun-api-key",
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

test("new source gates name only their credential family", () => {
  for (const id of ["google-api-key", "jwt", "slack-token", "webhook-secret"]) {
    const value = samples.find(([sample]) => sample === id)?.[1];
    assert.ok(value, id);
    const finding = scanSourceContent("packages/example/src/index.js", value).findings[0];
    assert.equal(finding.rule, id);
    assert.ok(!JSON.stringify(finding).includes(value));
    const without = CREDENTIAL_FAMILIES.map((family) => family.id === id
      ? { ...family, release: { ...family.release, source: { off: "mutant" } } }
      : family);
    assert.deepEqual(scanSourceContent("packages/example/src/index.js", value, without).findings, []);
  }
});

test("release credential gates accept ordinary text", () => {
  const text = "const title = 'Example session';";
  assert.deepEqual(scanSourceContent("packages/example/src/index.js", text).findings, []);
  assert.doesNotThrow(() => assertArchiveContent(text, "package/dist/index.js"));
  assert.doesNotThrow(() => assertNoCredential(text, "assets/example.js"));
});

test("source credential fixtures are reviewed by exact path, family and line", () => {
  for (const { path, rule, reason, changed } of [
    { path: "packages/serve/test/fixtures/scrub-negatives/code.txt", rule: "url-credential", reason: "Variable-reference negative fixture.", changed: (content) => content.replace("SERPAPI_API_KEY", "SERPAPI_API_KEY_CHANGED") },
    { path: "packages/serve/test/fixtures/scrub-negatives/sweep-shapes.txt", rule: "url-credential", reason: "Variable-reference negative fixture.", changed: (content) => content.replace("SEARCH_API_KEY", "SEARCH_API_KEY_CHANGED") },
    { path: "packages/serve/test/fixtures/scrub-negatives/sweep-shapes.txt", rule: "google-api-key", reason: "Known-shape boundary negative fixture.", changed: (content) => content.replace("bm9yZ2NvcmdlUXV1eFp6eVdpZGdldHM=", "bm9yZ2NvcmdlUXV1eFp6eVdpZGdldHM-changed") },
    { path: "packages/serve/test/fixtures/composio-webhook-vector.json", rule: "webhook-secret", reason: "Fixed webhook signature vector.", changed: (content) => content.replace("TestVectorOnly", "ChangedVector") },
    { path: "packages/serve/test/fixtures/scrub-negatives/GRAY.md", rule: "slack-token", reason: "Gray credential-shape fixture.", changed: (content) => content.replace(["xoxb", "your-token"].join("-"), ["xoxb", "changed-token"].join("-")) },
  ]) {
    const content = readFileSync(path, "utf8");
    const scanned = scanSourceContent(path, content);
    assert.ok(scanned.reviewed.some((review) => review.rule === rule && review.reason === reason), path);
    const changedScan = scanSourceContent(path, changed(content));
    assert.ok(changedScan.findings.some((finding) => finding.rule === rule), `${path}: a changed line is a finding`);
  }
});

test("console minification does not turn an ordinary password label into a credential", () => {
  const text = ['"Password"', ":", '"App password"'].join("");
  assert.doesNotThrow(() => assertNoCredential(text, "assets/example.js"));
  const broad = CREDENTIAL_FAMILIES.map((family) => family.id === "quoted-credential-assignment"
    ? { ...family, release: { ...family.release, console: family.release.source } }
    : family);
  assert.throws(() => assertNoCredential(text, "assets/example.js", broad), /quoted-credential-assignment/);
});

test("the source gate keeps its bearer coverage", () => {
  const token = "abcdefghijklmnopqrstuvwxyzABCDEF";
  for (const text of ["Authorization: Bearer " + token, "Authorization: Bearer" + " ".repeat(4) + token]) {
    assert.equal(gates.source(text), true);
  }
});

test("release gates keep URL passwords containing an apostrophe", () => {
  const text = ["https://user:", "pa'ssword", "@example.invalid/api"].join("");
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
