import assert from "node:assert/strict";
import { test } from "node:test";
import { redactedAnswer, redactedCall } from "../dist/key-refusal.js";
import { scanned } from "../dist/redact/match.js";
import { unstorable } from "../dist/learn/check.js";
import { redactSecrets } from "../dist/redact/secrets.js";
import { scrub } from "../dist/secret-cut.js";

const word = (length) => "a7P3k1wQ9gY8u6V0".repeat(Math.ceil(length / 16)).slice(0, length);
const hex = (length) => "0123456789abcdef".repeat(Math.ceil(length / 16)).slice(0, length);
const variants = (family, prefixes, body) => prefixes.map((prefix, index) => [`${family}-${index + 1}`, prefix + body]);
const json64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64");

// The tests assemble made-up values at run time. None comes from an account or service.
const samples = [
  ["huggingface-token", `hf_${word(36)}`],
  ...variants("digitalocean-token", ["dop_v1_", "doo_v1_", "dor_v1_"], hex(64)),
  ["pypi-token", `pypi-${"AgEIcHlwaS5vcmc"}${word(48)}`],
  ["sendgrid-key", `SG.${word(22)}.${word(43)}`],
  ...variants("stripe-key", ["sk_live_", "rk_live_", "sk_test_", "rk_test_"], word(32)),
  ["gitlab-token", `glpat-${word(24)}`],
  ["npm-token", `npm_${word(36)}`],
  ["linear-token", `lin_api_${word(40)}`],
  ["groq-key", `gsk_${word(52)}`],
  ["tailscale-key", `tskey-auth-${word(12)}-${word(24)}`],
  ["notion-token", `ntn_${"12345678901"}${word(35)}`],
  ["onepassword-token", `ops_${json64({ example: "x".repeat(68) })}`],
  ["vault-service-token", `hvs.${word(96)}`],
  ["vault-batch-token", `hvb.${word(146)}`],
  ["vault-recovery-token", `hvr.${word(96)}`],
  ...variants("vercel-token", ["vcp_", "vci_", "vca_", "vcr_", "vck_"], word(32)),
  ["databricks-token", `dapi${hex(32)}`],
  ["databricks-token-with-index", `dapi${hex(32)}-2`],
  ["figma-token", `figd_${word(40)}`],
  ...variants("shopify-token", ["shppa_", "shpca_", "shpat_", "shpss_"], word(32)),
  ["grafana-cloud-token", `glc_${word(40)}`],
  ["grafana-service-token", `glsa_${word(32)}_${hex(8)}`],
  ["sentry-organization-token", `sntrys_${json64({ iat: 0, org: "fixture" })}_${word(43)}`],
  ...variants("sentry-user-token", ["sntryu_", "sntrya_"], hex(64)),
  ...variants("doppler-token", ["dp.pt.", "dp.st.", "dp.sa.", "dp.said.", "dp.ct.", "dp.scim.", "dp.audit."], word(42)),
  ["doppler-config-token", `dp.st.fixture.${word(42)}`],
  ...variants("supabase-access-token", ["sbp_", "sbp_oauth_", "sbp_v0_"], hex(40)),
  ["supabase-secret-key", `sb_secret_${word(22)}_${word(8)}`],
  ["replicate-token", `r8_${word(37)}`],
  ["rubygems-token", `rubygems_${hex(48)}`],
  ["postman-key", `PMAK-${hex(24)}-${hex(34)}`],
  ["age-key", `AGE-SECRET-KEY-1${"QZRY9X8G".repeat(8).slice(0, 58)}`],
];

const before = "The fixture reads ";
const after = " in the report.";
const cut = `${before}[redacted]${after}`;
const readers = {
  served: (text) => redactedAnswer(text, []) === cut,
  tool: (text) => redactedCall(text, [], 512) === cut,
  learning: (text) => unstorable([{
    path: "workflows/example/README.md",
    status: "added",
    mode: "100644",
    bytes: Buffer.from(text),
  }]).some(({ rule }) => rule === "secret_shape"),
  share: async (text) => {
    const out = await scrub(text, { mode: "cut", held: [] });
    return out.ok && out.cuts.length === 1 && out.cuts[0].start === before.length && out.cuts[0].end === text.length - after.length;
  },
};

for (const [id, value] of samples) {
  for (const [reader, detects] of Object.entries(readers)) {
    test(`credential formats: ${reader} ${id}`, async () => {
      const text = `${before}${value}${after}`;
      assert.equal(await detects(text), true);
    });
  }
}

test("reading repeated credential prefixes stays within the work envelope", () => {
  const prefix = "pypi-AgEIcHlwaS5vcmc";
  const repeated = `${prefix}-`.repeat(50_000);
  scanned.chars = 0;
  assert.equal(redactSecrets(`before ${repeated} after`, [], Number.POSITIVE_INFINITY), "before [redacted] after");
  assert.ok(scanned.chars <= 128 * repeated.length);
});

test("reading repeated format fragments stays within the work envelope", () => {
  for (const fragment of ["ops_", "hvs.", "hvb.", "sntrys_", "SG.", "dp.pt."]) {
    const text = fragment.repeat(30_000);
    scanned.chars = 0;
    assert.equal(redactSecrets(text, [], Number.POSITIVE_INFINITY), text);
    const work = scanned.chars / text.length;
    assert.ok(work <= 128, `credential fragment read ${work.toFixed(1)} characters per character`);
  }
});
