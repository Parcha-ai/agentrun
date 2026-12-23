// The held values' check as it was before its search was made faster, compiled: the search for many needles, the cuts and
// the bytes read (runner/redact.ts, secret-rules.ts heldSpans, redact/). held-check-before.test.mjs reads it as the
// reference the check must agree with. Kept as built, so it is the code that ran, not a reading of it.
// before-entry.ts
import { isUtf8 } from "node:buffer";

// redact/secrets.ts
import { posix } from "node:path";

// redact/shapes.ts
var FORMAT = "format";
var ALL_FORMAT = { source: FORMAT, archive: FORMAT, console: FORMAT };
var NO_SOURCE = { source: { off: "source fixtures and documentation" }, archive: FORMAT, console: FORMAT };
var OFF_ALL = { source: { off: "covered by this family's combined release pattern" }, archive: { off: "covered by this family's combined release pattern" }, console: { off: "covered by this family's combined release pattern" } };
var SHAPE_ROWS = [
  { kind: "format", id: "aws-access-key", name: "AWS access key id", prefixes: ["AKIA", "ASIA"], scan: "fixed", chars: "upper-digit", count: 16, display: true, release: { source: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, archive: FORMAT, console: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ } },
  { kind: "format", id: "google-api-key", name: "Google API key", prefixes: ["AIza"], scan: "fixed", chars: "part", count: 35, display: true, release: ALL_FORMAT },
  { kind: "format", id: "private-key-block", name: "private key block", prefixes: ["-----BEGIN"], scan: "named", display: true, release: { source: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, archive: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, console: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/ } },
  { kind: "format", id: "github-token", name: "GitHub token", prefixes: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], scan: "run", chars: "alnum", min: 30, display: true, release: { source: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/, archive: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/, console: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})\b/ } },
  { kind: "format", id: "github-token", name: "GitHub token", prefixes: ["github_pat_"], scan: "run", chars: "word", min: 20, display: true, release: OFF_ALL },
  { kind: "format", id: "sk-key", name: "sk- key", prefixes: ["sk-"], scan: "run", chars: "part", min: 20, nonAlnumStart: true, display: true, release: { source: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{30,}\b/, archive: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{30,}\b/, console: /\bsk-(?:proj-|svcacct-|admin-|ant-(?:api|admin)\d{2}-)?[A-Za-z0-9_-]{20,}/ } },
  { kind: "format", id: "agentrun-api-key", name: "AgentRun API key", prefixes: ["ar_key_"], scan: "named", display: true },
  { kind: "format", id: "slack-token", name: "Slack token", prefixes: [..."abposre"].map((letter) => `xox${letter}-`).concat("xapp-"), scan: "run", chars: "alnum-dash", min: 10, display: true, release: { ...NO_SOURCE, source: FORMAT, console: /\bxox[abeoprs]-[A-Za-z0-9-]{20,}/ } },
  { kind: "format", id: "jwt", name: "JWT", prefixes: ["eyJ"], scan: "named", display: true, release: { ...ALL_FORMAT, console: /eyJ(?<!eyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}/ } },
  { kind: "format", id: "webhook-secret", name: "webhook signing secret", prefixes: ["whsec_"], scan: "named", display: true, release: { ...NO_SOURCE, source: FORMAT } },
  // Patterns already enforced on main stay byte-for-byte at that boundary; clean new families use their format scanner.
  { kind: "format", id: "url-password", name: "URL with a password", prefixes: ["://"], scan: "named", cut: "label", release: { source: /(?:https?:\/\/[^\s/:]+:[^\s/@]+@|\b[A-Za-z][A-Za-z0-9+.-]*:\/\/(?!\[)[^\s"'`<>\/${}:@]*:(?:(?!\$\{)[^\s"'`<>\/{}@])+@)/, archive: /https?:\/\/[^\s/:]+:[^\s/@]+@/, console: /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>/:@]+:[^\s"'`<>/@]+@/i } },
  { kind: "format", id: "bearer-token", name: "bearer token", prefixes: ["bearer"], scan: "named", cut: "label", ci: true, release: { source: /\bBearer\s+[A-Za-z0-9._-]{24,}/, archive: FORMAT, console: FORMAT } },
  { kind: "format", id: "url-credential", name: "URL parameter named like a credential", prefixes: ["?", "&"], scan: "named", cut: "label", release: { source: FORMAT, archive: FORMAT, console: FORMAT } },
  { kind: "format", id: "huggingface-token", name: "Hugging Face token", prefixes: ["hf_"], scan: "credential", tail: /^[A-Za-z0-9]{30,64}/, look: 64, body: "alnum", display: true, sharePatternName: "HF_TOKEN" },
  { kind: "format", id: "digitalocean-token", name: "DigitalOcean token", prefixes: ["dop_v1_", "doo_v1_", "dor_v1_"], scan: "credential", tail: /^[a-f0-9]{64}/, look: 64, display: true, sharePatternName: "DIGITALOCEAN_TOKEN" },
  { kind: "format", id: "pypi-token", name: "PyPI token", prefixes: ["pypi-AgEIcHlwaS5vcmc"], scan: "credential", tail: /^[A-Za-z0-9_-]{32,4096}/, look: 4096, extend: "part", display: true, sharePatternName: "PYPI_TOKEN" },
  { kind: "format", id: "sendgrid-key", name: "SendGrid key", prefixes: ["SG."], scan: "credential", tail: /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/, look: 66, body: "dotted", display: true, sharePatternName: "SENDGRID_KEY" },
  { kind: "format", id: "stripe-key", name: "Stripe key", prefixes: ["sk_live_", "rk_live_", "sk_test_", "rk_test_"], scan: "credential", tail: /^[A-Za-z0-9]{24,128}/, look: 128, body: "alnum" },
  { kind: "format", id: "gitlab-token", name: "GitLab token", prefixes: ["glpat-"], scan: "credential", tail: /^[A-Za-z0-9_-]{20,128}/, look: 128, display: true },
  { kind: "format", id: "npm-token", name: "npm token", prefixes: ["npm_"], scan: "credential", tail: /^\w{36}/, look: 36, display: true },
  { kind: "format", id: "linear-token", name: "Linear token", prefixes: ["lin_api_"], scan: "credential", tail: /^\w{32,128}/, look: 128 },
  { kind: "format", id: "groq-key", name: "Groq key", prefixes: ["gsk_"], scan: "credential", tail: /^[A-Za-z0-9]{52}/, look: 52, body: "alnum" },
  { kind: "format", id: "tailscale-key", name: "Tailscale key", prefixes: ["tskey-"], scan: "credential", tail: /^[a-z]{2,20}-\w{8,40}-\w{16,60}/, look: 122 },
  { kind: "format", id: "notion-token", name: "Notion token", prefixes: ["ntn_"], scan: "credential", tail: /^\d{11}[A-Za-z0-9]{35}/, look: 46 },
  { kind: "format", id: "onepassword-token", name: "1Password token", prefixes: ["ops_"], scan: "credential", tail: /^eyJ[A-Za-z0-9+/]{48,1021}={0,2}/, look: 1026, body: "base64" },
  { kind: "format", id: "vault-service-token", name: "Vault service token", prefixes: ["hvs."], scan: "credential", tail: /^[A-Za-z0-9_-]{24,256}/, look: 256 },
  { kind: "format", id: "vault-batch-token", name: "Vault batch token", prefixes: ["hvb."], scan: "credential", tail: /^[A-Za-z0-9_-]{24,512}/, look: 512 },
  { kind: "format", id: "vault-recovery-token", name: "Vault recovery token", prefixes: ["hvr."], scan: "credential", tail: /^[A-Za-z0-9_-]{24,256}/, look: 256 },
  { kind: "format", id: "vercel-token", name: "deployment token", prefixes: ["vcp_", "vci_", "vca_", "vcr_", "vck_"], scan: "credential", tail: /^[A-Za-z0-9]{20,60}/, look: 60, body: "alnum" },
  { kind: "format", id: "databricks-token", name: "Databricks token", prefixes: ["dapi"], scan: "credential", tail: /^[A-Fa-f0-9]{32}(?:-\d)?/, look: 34 },
  { kind: "format", id: "figma-token", name: "Figma token", prefixes: ["figd_"], scan: "credential", tail: /^[A-Za-z0-9_-]{40,200}/, look: 200 },
  { kind: "format", id: "shopify-token", name: "Shopify token", prefixes: ["shppa_", "shpca_", "shpat_", "shpss_"], scan: "credential", tail: /^[A-Za-z0-9]{32,64}/, look: 64, body: "alnum" },
  { kind: "format", id: "grafana-cloud-token", name: "Grafana Cloud token", prefixes: ["glc_"], scan: "credential", tail: /^[A-Za-z0-9+/]{32,400}={0,2}/, look: 402, body: "base64" },
  { kind: "format", id: "grafana-service-token", name: "Grafana service token", prefixes: ["glsa_"], scan: "credential", tail: /^[A-Za-z0-9]{32}_[A-Fa-f0-9]{8}/, look: 41 },
  { kind: "format", id: "sentry-organization-token", name: "Sentry organization token", prefixes: ["sntrys_eyJ"], scan: "credential", tail: /^[A-Za-z0-9+/]{8,509}={0,2}_[A-Za-z0-9_-]{43}/, look: 555, body: "signed" },
  { kind: "format", id: "sentry-user-token", name: "Sentry token", prefixes: ["sntryu_", "sntrya_"], scan: "credential", tail: /^[A-Fa-f0-9]{64}/, look: 64 },
  { kind: "format", id: "doppler-token", name: "Doppler token", prefixes: ["dp.pt.", "dp.st.", "dp.sa.", "dp.said.", "dp.ct.", "dp.scim.", "dp.audit."], scan: "credential", tail: /^(?:[A-Za-z0-9_-]{1,64}\.)?[A-Za-z0-9]{40,64}/, look: 129, body: "dotted" },
  { kind: "format", id: "supabase-access-token", name: "Supabase access token", prefixes: ["sbp_oauth_", "sbp_v0_", "sbp_"], scan: "credential", tail: /^[a-f0-9]{40}/, look: 40 },
  { kind: "format", id: "supabase-secret-key", name: "Supabase secret key", prefixes: ["sb_secret_"], scan: "credential", tail: /^[A-Za-z0-9_-]{30,80}/, look: 80 },
  { kind: "format", id: "replicate-token", name: "Replicate token", prefixes: ["r8_"], scan: "credential", tail: /^[A-Za-z0-9]{37,40}/, look: 40, body: "alnum" },
  { kind: "format", id: "rubygems-token", name: "RubyGems token", prefixes: ["rubygems_"], scan: "credential", tail: /^[a-f0-9]{48}/, look: 48 },
  { kind: "format", id: "postman-key", name: "Postman key", prefixes: ["PMAK-"], scan: "credential", tail: /^[a-f0-9]{24}-[a-f0-9]{34}/, look: 59 },
  { kind: "format", id: "age-key", name: "age private key", prefixes: ["AGE-SECRET-KEY-1"], scan: "credential", tail: /^[023456789ACDEFGHJKLMNPQRSTUVWXYZ]{58}/, look: 58 },
  // Existing cut descriptions for values found by another rule.
  { kind: "format", id: "age-key", prefixes: ["AGE-SECRET-KEY-"], scan: "display", display: true },
  { kind: "format", id: "model-api-key", prefixes: ["sk-ant-", "sk-proj-"], scan: "display", display: true },
  // Release artifacts also refuse credential assignments whose value has no identifying prefix.
  {
    kind: "release",
    id: "aws-secret-access-key",
    name: "AWS secret access key",
    scan: "release",
    pattern: /\baws_secret_access_key\s*[:=]\s*["'][A-Za-z0-9/+=]{40}["']/i,
    release: ALL_FORMAT
  },
  {
    kind: "release",
    id: "quoted-credential-assignment",
    name: "quoted credential assignment",
    scan: "release",
    pattern: /\b(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[=:]\s*["'][A-Za-z0-9_./+=-]{24,}["']/i,
    release: {
      source: /(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[=:]\s*["'][^"'\n]{8,}["']/i,
      archive: /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][A-Za-z0-9_./+=-]{24,}["']/i,
      console: FORMAT
    }
  },
  // Learning-only numbers take their meaning from the words before them.
  // Account numbers have at least six digits. A count before the word, a date, a year, or a card's last four stays.
  {
    kind: "money",
    id: "bank-account-number",
    name: "bank account number",
    prefixes: ["bank", "account", "acct", "a/c"],
    scan: "word",
    head: 40,
    digits: true,
    pattern: /\b(?:bank\s{1,3})?(?:account|acct|a\/c)(?:\s{1,3}(?:number|no\.?|num))?\s{0,3}(?:#|:|\bis\b)?\s{0,3}(?!\d{4}-\d{2}-\d{2}\b)\d(?:[ -]?\d){5,}/
  },
  {
    // An IBAN has two letters, two check digits, then ten to thirty letters or digits.
    kind: "money",
    id: "iban",
    name: "IBAN",
    prefixes: ["iban"],
    scan: "word",
    head: 80,
    pattern: /\bIBAN\s{0,3}(?:#|:|\bis\b)?\s{0,3}[A-Z]{2}\d{2}(?:\s?[A-Z0-9]){10,30}/
  },
  {
    // The name ends at a word boundary so a UUID's last group cannot read as an ABA number.
    kind: "money",
    id: "routing-number",
    name: "routing number",
    prefixes: ["routing", "aba"],
    scan: "word",
    head: 40,
    pattern: /\b(?:routing|ABA)\b(?:\s{1,3}(?:number|no\.?|num))?\s{0,3}(?:#|:|\bis\b)?\s{0,3}\d{9}\b/
  },
  {
    // A UK sort code has three pairs of digits.
    kind: "money",
    id: "sort-code",
    name: "sort code",
    prefixes: ["sort"],
    scan: "word",
    head: 40,
    pattern: /\bsort\s{1,3}code\s{0,3}(?:#|:|\bis\b)?\s{0,3}\d{2}[- ]?\d{2}[- ]?\d{2}\b/
  }
];
var DISPLAY_PREFIXES = SHAPE_ROWS.filter((row) => row.kind === "format" && row.display === true).flatMap((row) => row.prefixes).sort((a, b) => b.length - a.length);
var CREDENTIAL_FORMATS = SHAPE_ROWS.filter((row) => row.scan === "credential");
function literalPrefixes(prefixes) {
  return prefixes.map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}
var SHARE_FORMATS = CREDENTIAL_FORMATS.flatMap(({ id, prefixes, tail, sharePatternName }) => {
  if (!sharePatternName) return [];
  const starts = literalPrefixes(prefixes);
  return [{ id, patternName: sharePatternName, pattern: new RegExp(`(?:${starts})${tail.source.slice(1)}`, "g") }];
});

// redact/match.ts
var scanned = { chars: 0 };
function isSpace(code) {
  if (code < 128) return code === 32 || code >= 9 && code <= 13;
  return code === 160 || code === 5760 || code >= 8192 && code <= 8202 || code === 8232 || code === 8233 || code === 8239 || code === 8287 || code === 12288 || code === 65279;
}
var UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
var LOWER = "abcdefghijklmnopqrstuvwxyz";
var DIGIT = "0123456789";
var ALNUM = UPPER + LOWER + DIGIT;
var tableOf = (chars) => {
  const table = new Uint8Array(128);
  for (const char of chars) table[char.charCodeAt(0)] = 1;
  return table;
};
var only = (chars) => {
  const table = tableOf(chars);
  return (code) => code < 128 && table[code] === 1;
};
var allBut = (chars) => {
  const table = tableOf(chars);
  return (code) => (code < 128 ? table[code] === 0 : true) && !isSpace(code);
};
var WORD = only(`${ALNUM}_`);
var ALNUM_CLASS = only(ALNUM);
var PART = only(`${ALNUM}_-`);
var isDigit = (code) => code >= 48 && code <= 57;
function run(text, from, cls) {
  let at = from;
  while (at < text.length && cls(text.charCodeAt(at))) at++;
  scanned.chars += at - from + 1;
  return at;
}
function fixed(text, from, count, cls) {
  let at = from;
  while (at < text.length && at - from < count && cls(text.charCodeAt(at))) at++;
  scanned.chars += at - from + 1;
  return at - from === count;
}
function seek(hay, prefix, from) {
  const at = hay.indexOf(prefix, from);
  scanned.chars += (at < 0 ? hay.length : at + prefix.length) - from;
  return at < 0 ? Number.POSITIVE_INFINITY : at;
}
function find(hay, needle, from) {
  const at = hay.indexOf(needle, from);
  scanned.chars += Math.max(0, (at < 0 ? hay.length : at + needle.length) - from);
  return at;
}
var BLOCK = 4;
var WINDOW_LEAST = 8;
var WINDOW_MOST = 16;
var TOGETHER_LEAST = 24;
var blockAt = (text, at, mask) => Math.imul(text.charCodeAt(at) ^ text.charCodeAt(at + 1) << 8 ^ text.charCodeAt(at + 2) << 16 ^ text.charCodeAt(at + 3) << 24, 2654435761) >>> 12 & mask;
function togetherOf(needles) {
  const always = Uint8Array.from(needles, (needle) => needle.length < WINDOW_LEAST ? 1 : 0);
  const size = needles.reduce((least, needle) => needle.length < WINDOW_LEAST ? least : Math.min(least, needle.length), WINDOW_MOST);
  const mask = 2 ** Math.min(17, Math.ceil(Math.log2(needles.length * (size - BLOCK + 1))) + 2) - 1;
  const headMask = 2 ** Math.min(17, Math.ceil(Math.log2(needles.length)) + 1) - 1;
  const shift = new Uint8Array(mask + 1).fill(size - BLOCK + 1);
  const heads = new Int32Array(headMask + 1).fill(-1);
  const next = new Int32Array(needles.length);
  for (const [index, needle] of needles.entries()) {
    if (always[index]) continue;
    for (let at = 0; at + BLOCK <= size; at++) {
      const block = blockAt(needle, at, mask);
      shift[block] = Math.min(shift[block], size - BLOCK - at);
    }
    const last = blockAt(needle, size - BLOCK, mask);
    next[index] = heads[last & headMask];
    heads[last & headMask] = index;
  }
  return { size, mask, headMask, shift, heads, next, always };
}
var TOGETHER = /* @__PURE__ */ new WeakMap();
function maybeIn(hay, needles) {
  if (needles.length < TOGETHER_LEAST) return needles;
  let together = TOGETHER.get(needles);
  if (!together) TOGETHER.set(needles, together = togetherOf(needles));
  const { size, mask, headMask, shift, heads, next, always } = together;
  const may = always.slice();
  scanned.chars += hay.length;
  let left = hay.length;
  for (let end = size; end <= hay.length; ) {
    const block = blockAt(hay, end - BLOCK, mask);
    const move = shift[block];
    if (move > 0) {
      end += move;
      continue;
    }
    for (let index = heads[block & headMask]; index >= 0; index = next[index]) {
      const cost = may[index] ? 1 : needles[index].length;
      scanned.chars += cost;
      left -= cost;
      if (left < 0) return needles;
      if (!may[index] && hay.startsWith(needles[index], end - size)) may[index] = 1;
    }
    end++;
  }
  return needles.filter((_, index) => may[index] === 1);
}
var asciiLower = (text) => NOT_ASCII.test(text) ? text.replace(/[A-Z]+/g, (upper) => upper.toLowerCase()) : text.toLowerCase();
var NOT_ASCII = /[^\u0000-\u007f]/;
var none = (next) => ({ start: -1, end: -1, next });
var prefixRun = (kind, prefixes, cls, min, guard) => ({
  kind,
  prefixes,
  scan(text, at, prefix) {
    if (guard && !guard(text, at)) return none(at + 1);
    const from = at + prefix.length;
    const end = run(text, from, cls);
    const next = end - (prefix.length - 1);
    return end - from >= min ? { start: at, end, next } : none(next);
  }
});
var prefixFixed = (kind, prefixes, cls, count) => ({
  kind,
  prefixes,
  scan: (text, at, prefix) => fixed(text, at + prefix.length, count, cls) ? { start: at, end: at + prefix.length + count, next: at + 1 } : none(at + 1)
});
var PRIVATE_KEY_TYPE = only(` ${UPPER}${DIGIT}`);
function armorEnd(text, at, head) {
  const from = at + head;
  let end = from;
  while (end < text.length && end - from < 140 && PRIVATE_KEY_TYPE(text.charCodeAt(end))) end++;
  scanned.chars += end - from + 1;
  const length = end - from;
  if (length >= 140 || !text.startsWith("-----", end)) return -1;
  for (let i = Math.max(0, length - 75); i <= Math.min(64, length - 11); i++) {
    scanned.chars += 11;
    if (text.startsWith("PRIVATE KEY", from + i)) return end + 5;
  }
  return -1;
}
var KEY_BODY_MAX = 16384;
var KEY_LINES = 1024;
var KEY_HEADER_MAX = 256;
var KEY_BASE64 = only(`${ALNUM}+=`);
var KEY_HEADER_TEXT = (code) => code !== 10 && code !== 13 && code !== 92 && code !== 34 && code !== 39 && code !== 60;
var KEY_HEADER_WORDS = ["Proc-Type:", "DEK-Info:", "Version:", "Comment:"];
function backslashes(text, at) {
  let end = at;
  while (end < text.length && end - at < 9 && text.charCodeAt(end) === 92) end++;
  scanned.chars += end - at + 1;
  return end - at;
}
function escapeEnd(text, at, chars) {
  const count = backslashes(text, at);
  const ok = count >= 1 && count <= 8 && at + count < text.length && chars.includes(text[at + count]);
  return ok ? at + count + 1 : -1;
}
function keyBreaks(text, at) {
  if (at >= text.length) return [];
  scanned.chars += 2;
  const code = text.charCodeAt(at);
  if (code === 13) return text.charCodeAt(at + 1) === 10 ? [at + 2, at + 1] : [at + 1];
  if (code === 10) return [at + 1];
  if (code !== 92) return [];
  const count = backslashes(text, at);
  if (count > 8) return [];
  const after = text[at + count];
  if (after === "n") return [at + count + 1];
  if (after !== "r") return [];
  const lf = escapeEnd(text, at + count + 1, "n");
  return lf >= 0 ? [lf, at + count + 1] : [at + count + 1];
}
function keyBlanks(text, at) {
  let end = at;
  for (; ; ) {
    const code = text.charCodeAt(end);
    scanned.chars += 1;
    if (code === 32 || code === 9) end++;
    else if (code !== 92) return end;
    else {
      const tab = escapeEnd(text, end, "t");
      if (tab < 0) return end;
      end = tab;
    }
  }
}
function keyBase64(text, at) {
  let end = at;
  for (let count = 0; count < KEY_BODY_MAX; count++) {
    const code = text.charCodeAt(end);
    scanned.chars += 1;
    if (KEY_BASE64(code) || code === 47) end++;
    else if (code !== 92) return end;
    else {
      const slash = escapeEnd(text, end, "/");
      if (slash < 0) return end;
      end = slash;
    }
  }
  return end;
}
function keyHeaderLine(text, at) {
  for (const word of KEY_HEADER_WORDS) {
    scanned.chars += word.length;
    if (!text.startsWith(word, at)) continue;
    const from = at + word.length;
    let end = from;
    while (end < text.length && end - from < KEY_HEADER_MAX && KEY_HEADER_TEXT(text.charCodeAt(end))) end++;
    scanned.chars += end - from + 1;
    return end;
  }
  return -1;
}
function keyLineEnds(text, at) {
  if (at >= text.length) return true;
  scanned.chars += 1;
  const code = text.charCodeAt(at);
  if (code === 10 || code === 13 || code === 34 || code === 39 || code === 60) return true;
  return code === 92 && escapeEnd(text, at, `rn"'`) >= 0;
}
function keyLine(text, at) {
  const start = keyBlanks(text, at);
  const base64 = keyBase64(text, start);
  if (base64 > start) {
    const end = keyBlanks(text, base64);
    if (keyLineEnds(text, end)) return end;
  }
  const header = keyHeaderLine(text, start);
  if (header >= 0) {
    const end = keyBlanks(text, header);
    if (keyLineEnds(text, end)) return end;
  }
  return keyLineEnds(text, start) ? start : -1;
}
function keyNextLine(text, at) {
  for (const start of keyBreaks(text, at)) {
    const end = keyLine(text, start);
    if (end >= 0) return end;
  }
  return -1;
}
function keyEndLine(text, header) {
  const dashes = find(text, "-----", header);
  if (dashes < 0 || dashes - header > KEY_BODY_MAX) return -1;
  scanned.chars += 3;
  return text.startsWith("-----END", dashes) ? armorEnd(text, dashes, 8) : -1;
}
function keyBodyLines(text, header) {
  let end = keyNextLine(text, header);
  if (end < 0) end = keyLine(text, header);
  for (let lines = 1; end >= 0 && lines < KEY_LINES; lines++) {
    const next = keyNextLine(text, end);
    if (next < 0) break;
    end = next;
  }
  return end;
}
var PRIVATE_KEY = {
  scan(text, at) {
    const header = armorEnd(text, at, 10);
    if (header < 0) return none(at + 1);
    const whole = keyEndLine(text, header);
    if (whole >= 0) return { start: at, end: whole, next: whole };
    const lines = keyBodyLines(text, header);
    return lines >= 0 ? { start: at, end: lines, next: lines } : { start: at, end: header, next: at + 1 };
  }
};
var JWT = {
  scan(text, at) {
    let back = at - 1;
    while (back >= 0 && PART(text.charCodeAt(back))) {
      if (back >= 2 && text.startsWith("eyJ", back - 2)) {
        scanned.chars += at - back;
        return none(at + 1);
      }
      back--;
    }
    scanned.chars += at - back;
    const first = run(text, at + 3, PART);
    if (first - (at + 3) < 8 || text[first] !== ".") return none(first - 2);
    if (!text.startsWith("eyJ", first + 1)) return none(first + 1);
    const second = run(text, first + 4, PART);
    if (second - (first + 4) < 8 || text[second] !== ".") return none(second - 2);
    const third = run(text, second + 1, PART);
    if (third - (second + 1) < 8) return none(third - 2);
    return { start: at, end: third, next: first + 1 };
  }
};
var WEBHOOK_BODY = only(`${ALNUM}+/`);
var WEBHOOK_SECRET = {
  scan(text, at) {
    const from = at + 6;
    const body = run(text, from, WEBHOOK_BODY);
    if (body - from < 24) return none(body - 5);
    let end = body;
    while (end < body + 2 && text[end] === "=") end++;
    return { start: at, end, next: body - 5 };
  }
};
var URL_USER = allBut("/?#@:");
var URL_PASS = allBut("/?#@");
var SED_HOST = only(`${ALNUM}._~-`);
var SED_TARGET = only(`${ALNUM}.-`);
var isBlank = (char) => char === " " || char === "	";
function inSedCapture(text, at, end) {
  let head = text.startsWith("https", at - 5) ? at - 5 : text.startsWith("http", at - 4) ? at - 4 : -1;
  if (head < 0 || !text.startsWith("'s|", head - 3)) return false;
  head -= 3;
  let blanks = head;
  while (blanks > 0 && isBlank(text[blanks - 1])) blanks--;
  if (blanks === head || !text.startsWith("-n", blanks - 2)) return false;
  const flag = blanks - 2;
  blanks = flag;
  while (blanks > 0 && isBlank(text[blanks - 1])) blanks--;
  scanned.chars += at - blanks;
  if (blanks === flag || !text.startsWith("sed", blanks - 3)) return false;
  const sed = blanks - 3;
  if (sed > 0 && !(isSpace(text.charCodeAt(sed - 1)) || text[sed - 1] === ";" || text[sed - 1] === "(")) return false;
  let tail = at + 3;
  if (text.startsWith("[^:]*", tail)) tail += 5;
  else {
    const host = run(text, tail, SED_HOST);
    if (host === tail) return false;
    tail = host;
  }
  if (!text.startsWith(":\\([^@]*\\)@", tail)) return false;
  const target = run(text, tail + 11, SED_TARGET);
  if (target === tail + 11 || !text.startsWith("|\\1|p'", target)) return false;
  return end <= target + 6;
}
var URL_PASSWORD = {
  scan(text, at) {
    const user = run(text, at + 3, URL_USER);
    if (user === at + 3 || text[user] !== ":") return none(user - 2);
    const password = run(text, user + 1, URL_PASS);
    if (text[password] !== "@") return none(password - 2);
    return inSedCapture(text, at, password + 1) ? none(password - 2) : { start: at, end: password + 1, next: password - 2 };
  }
};
var BEARER_TOKEN_CLASS = only(`${ALNUM}._~+/-`);
var BEARER_TOKEN = {
  scan(text, at) {
    if (at > 0 && WORD(text.charCodeAt(at - 1))) return none(at + 1);
    let token = at + 6;
    while (token < text.length && token - (at + 6) < 4 && isSpace(text.charCodeAt(token))) token++;
    scanned.chars += token - at - 5;
    const blanks = token - (at + 6);
    if (blanks < 1 || blanks > 3) return none(at + 1);
    let end = token;
    let digit = false;
    for (; end < text.length; end++) {
      const code = text.charCodeAt(end);
      if (!BEARER_TOKEN_CLASS(code)) break;
      digit ||= isDigit(code);
    }
    scanned.chars += end - token + 1;
    if (end - token < 20 || !digit) return none(token);
    const body = end;
    while (end < body + 2 && text[end] === "=") end++;
    return { start: token, end, next: token };
  }
};
var CREDENTIAL_NAMES = /* @__PURE__ */ new Set([
  ...["api", "access", "auth", "id", "refresh", "client"].flatMap((head) => {
    const tail = head === "api" ? "key" : head === "client" ? "secret" : "token";
    return [`${head}${tail}`, `${head}_${tail}`, `${head}-${tail}`];
  }),
  "x-amz-signature",
  "x-amz-security-token",
  "x-goog-signature",
  "token",
  "secret",
  "password",
  "passwd",
  "signature",
  "sig"
]);
var NAME_CHAR = only(`${UPPER}${LOWER}_-`);
var URL_VALUE = allBut("&#\"'`<>\\[]");
var URL_CREDENTIAL = {
  scan(text, at) {
    let name = at + 1;
    while (name < text.length && name - at <= 21 && NAME_CHAR(text.charCodeAt(name))) name++;
    scanned.chars += name - at;
    if (text[name] !== "=" || !CREDENTIAL_NAMES.has(text.slice(at + 1, name).toLowerCase())) return none(at + 1);
    const end = run(text, name + 1, URL_VALUE);
    return end - (name + 1) >= 16 ? { start: name + 1, end, next: end } : none(end);
  }
};
var isUpper = (code) => code >= 65 && code <= 90;
var AGENTRUN_API_KEY = {
  scan(text, at, prefix) {
    const from = at + prefix.length;
    let end = from;
    let mixed = false;
    for (; end < text.length; end++) {
      const code = text.charCodeAt(end);
      if (!PART(code)) break;
      mixed ||= isDigit(code) || isUpper(code);
    }
    scanned.chars += end - from + 1;
    const next = end - (prefix.length - 1);
    return end - from >= 43 && mixed ? { start: at, end, next } : none(next);
  }
};
var NAMED_FORMATS = {
  "private-key-block": PRIVATE_KEY,
  "agentrun-api-key": AGENTRUN_API_KEY,
  jwt: JWT,
  "webhook-secret": WEBHOOK_SECRET,
  "url-password": URL_PASSWORD,
  "bearer-token": BEARER_TOKEN,
  "url-credential": URL_CREDENTIAL
};
var FORMAT_CHARS = {
  "upper-digit": only(UPPER + DIGIT),
  alnum: ALNUM_CLASS,
  word: WORD,
  part: PART,
  "alnum-dash": only(`${ALNUM}-`)
};
function formatShape(row) {
  if (row.scan === "named") {
    return { kind: row.name, prefixes: row.prefixes, ...row.ci ? { ci: true } : {}, scan: NAMED_FORMATS[row.id].scan };
  }
  const chars = FORMAT_CHARS[row.chars];
  if (row.scan === "fixed") return prefixFixed(row.name, row.prefixes, chars, row.count);
  const guard = row.nonAlnumStart ? (text, at) => at === 0 || !ALNUM_CLASS(text.charCodeAt(at - 1)) : void 0;
  return prefixRun(row.name, row.prefixes, chars, row.min, guard);
}
var FORMAT_SHAPES = SHAPE_ROWS.filter((row) => row.scan === "fixed" || row.scan === "run" || row.scan === "named").map((row) => ({ id: row.id, cut: row.scan === "named" && row.cut === "label" ? "label" : "format", shape: formatShape(row) }));
var CREDENTIAL_BODY = {
  alnum: ALNUM_CLASS,
  base64: only(`${ALNUM}+/=`),
  dotted: only(`${ALNUM}_-.`),
  signed: only(`${ALNUM}_-+/=`)
};
var credentialShapes = CREDENTIAL_FORMATS.map((row) => {
  const chars = row.body ? CREDENTIAL_BODY[row.body] : PART;
  return {
    kind: row.name,
    credential: row.id,
    prefixes: row.prefixes,
    scan(text, at, prefix) {
      scanned.chars += 3;
      const previous = text.charCodeAt(at - 1);
      if (ALNUM_CLASS(previous) && !(text[at - 2] === "\\" && "nrt".includes(text[at - 1]))) return none(at + 1);
      const from = at + prefix.length;
      const limit = Math.min(text.length, from + row.look);
      let stop = from;
      while (stop < limit && chars(text.charCodeAt(stop))) stop++;
      const tail = text.slice(from, stop);
      scanned.chars += 2 * tail.length + 1;
      const match = row.tail.exec(tail);
      if (!match) return none(at + 1);
      const to = from + match[0].length;
      const end = row.extend ? run(text, to, PART) : to;
      return { start: at, end, next: row.extend ? end : at + 1 };
    }
  };
});
var credentialByPrefix = new Map(credentialShapes.flatMap((shape) => shape.prefixes.map((prefix) => [prefix, shape])));
var credentialPrefixes = new RegExp(literalPrefixes([...credentialByPrefix.keys()].sort((a, b) => b.length - a.length)), "g");
function credentialSpans(text) {
  const byId = /* @__PURE__ */ new Map();
  const extendedTo = /* @__PURE__ */ new Map();
  let from = 0;
  for (const match of text.matchAll(credentialPrefixes)) {
    const prefix = match[0];
    const at = match.index;
    scanned.chars += at + prefix.length - from;
    from = at + prefix.length;
    const shape = credentialByPrefix.get(prefix);
    if (at < (extendedTo.get(shape) ?? 0)) continue;
    const found = shape.scan(text, at, prefix);
    if (found.start < 0) continue;
    const id = shape.credential;
    if (found.next > at + prefix.length) extendedTo.set(shape, found.next);
    const spans = byId.get(id);
    if (spans) spans.push([found.start, found.end]);
    else byId.set(id, [[found.start, found.end]]);
  }
  scanned.chars += text.length - from;
  return byId;
}
var SECRET_SHAPES = [...FORMAT_SHAPES.map(({ shape }) => shape), ...credentialShapes];
var besideWord = (kind, words, pattern, head, digits = false) => {
  const sticky = new RegExp(pattern.source, "iy");
  return {
    kind,
    prefixes: words,
    ci: true,
    scan(text, at) {
      let reach = Math.min(text.length, at + head);
      if (digits) while (reach < text.length && /[\d -]/.test(text[reach])) reach++;
      scanned.chars += reach - at + 1;
      sticky.lastIndex = at;
      const match = sticky.exec(text);
      return match ? { start: at, end: at + match[0].length, next: at + 1 } : none(at + 1);
    }
  };
};
var MONEY_SHAPES = SHAPE_ROWS.filter((row) => row.kind === "money").map((row) => besideWord(row.name, row.prefixes, row.pattern, row.head, row.digits));
function spansOf(text, lower, shape, first = false) {
  const hay = shape.ci ? lower() : text;
  const { prefixes } = shape;
  const next = prefixes.map(() => -1);
  const out = [];
  for (let from = 0; ; ) {
    let at = Number.POSITIVE_INFINITY;
    let prefix = "";
    for (let i = 0; i < prefixes.length; i++) {
      if (next[i] < from) next[i] = seek(hay, prefixes[i], from);
      if (next[i] < at) {
        at = next[i];
        prefix = prefixes[i];
      }
    }
    if (at === Number.POSITIVE_INFINITY) return out;
    const found = shape.scan(text, at, prefix);
    if (found.start >= 0) {
      out.push([found.start, found.end]);
      if (first) return out;
    }
    from = Math.max(at + 1, found.next);
  }
}
function lowered(text) {
  let low;
  return () => {
    if (low === void 0) {
      scanned.chars += text.length;
      low = asciiLower(text);
    }
    return low;
  };
}
function shapeKinds(text, shapes) {
  const lower = lowered(text);
  const kinds = [];
  let credentials;
  for (const shape of shapes) {
    if (kinds.includes(shape.kind)) continue;
    const has = shape.credential ? (credentials ??= credentialSpans(text)).has(shape.credential) : spansOf(text, lower, shape, true).length > 0;
    if (has) kinds.push(shape.kind);
  }
  return kinds;
}
function places(hay, needle, out) {
  if (!needle) return;
  for (let at = find(hay, needle, 0); at >= 0; at = find(hay, needle, at + 1)) out.push([at, at + needle.length]);
}
var isSeparator = (code) => code === 45 || code === 95 || code === 58 || code === 46;
var SEPARATORS = /[-_:.]+/g;
function foldSpans(text, folds, out) {
  scanned.chars += 2 * text.length;
  const flat = asciiLower(text).replace(SEPARATORS, "");
  const found = maybeIn(flat, folds).filter((needle) => needle && find(flat, needle, 0) >= 0);
  if (!found.length) return;
  scanned.chars += text.length;
  const at = new Int32Array(flat.length);
  let count = 0;
  for (let i = 0; i < text.length; i++) if (!isSeparator(text.charCodeAt(i))) at[count++] = i;
  const stretch = new Int32Array(count);
  for (let k = 1; k < count; k++) stretch[k] = at[k] - at[k - 1] > 2 ? k : stretch[k - 1];
  for (const needle of found) {
    for (let i = find(flat, needle, 0); i >= 0; i = find(flat, needle, i + 1)) {
      const last = i + needle.length - 1;
      if (stretch[last] <= i) out.push([at[i], at[last] + 1]);
    }
  }
}
function merged(found) {
  scanned.chars += found.length;
  const out = [];
  for (const [start, end] of [...found].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}
function cutAt(text, spans) {
  scanned.chars += text.length;
  let out = "";
  let from = 0;
  for (const [start, end] of spans) {
    out += `${text.slice(from, start)}[redacted]`;
    from = end;
  }
  return out + text.slice(from);
}
var HEX = only("0123456789abcdefABCDEF");
var BLANKS = /[\t-\r ]+/y;
var isControl = (code) => code <= 8 || code >= 14 && code <= 31 || code >= 127 && code <= 159;
var isTerminal = (code) => code === 27 || code === 7 || code === 8 || code === 155 || code === 156 || code === 157;
var SEPARATOR = "\uFFFF";
var IGNORABLE = /[\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000e-\u001f\u007f-\u009f\u2800\ud800-\udfff\ue000-\uf8ff\ufdd0-\ufdef\ufff9-\ufffb\ufffe\uffff]+/gu;
var GONE = /[\s\p{Default_Ignorable_Code_Point}]+/gu;
var MARKS = /\p{M}+/gu;
var squeeze = (text) => text.replace(IGNORABLE, "").normalize("NFKD").replace(MARKS, "").normalize("NFKC").replace(GONE, "");
var SQUEEZE_KEPT_MAX = 16;
var SQUEEZE_KEPT_COUNT = 4096;
function squeezeOnce() {
  const made = /* @__PURE__ */ new Map();
  return (text) => {
    if (text.length > SQUEEZE_KEPT_MAX) return squeeze(text);
    let out = made.get(text);
    if (out === void 0) {
      out = squeeze(text);
      if (made.size < SQUEEZE_KEPT_COUNT) made.set(text, out);
    }
    return out;
  };
}
var PERCENT = {
  name: "percent",
  trigger: "%",
  decode(text, at, unit) {
    let end = at;
    while (text[end] === "%" && HEX(text.charCodeAt(end + 1)) && HEX(text.charCodeAt(end + 2))) end += 3;
    scanned.chars += end - at + 3;
    if (end === at) return -1;
    decoded(text, at, end, unit);
    return end;
  }
};
var PLUS = { name: "plus", trigger: "+", decode: (_text, at, unit) => (scanned.chars++, unit(" ", at, at + 1), at + 1) };
var ESCAPED = {
  n: "\n",
  r: "\r",
  t: "	",
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f"
};
function unescaped(text, at) {
  if (at >= text.length) return void 0;
  scanned.chars += Math.min(6, text.length - at);
  if (text[at] !== "\\") return { char: text[at], end: at + 1 };
  const next = text[at + 1];
  if (next !== void 0 && ESCAPED[next] !== void 0) return { char: ESCAPED[next], end: at + 2 };
  if (next !== "u") return void 0;
  for (let i = at + 2; i < at + 6; i++) if (!HEX(text.charCodeAt(i))) return void 0;
  return { char: String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16)), end: at + 6 };
}
var jsonEscape = (dropQuote, levels = 2) => ({
  name: levels === 1 ? "json-once" : dropQuote ? "json" : "json-quoted",
  trigger: "\\",
  decode(text, at, unit) {
    const put = (char, end) => {
      if (!dropQuote || char !== '"') unit(char, at, end);
      return end;
    };
    const first = unescaped(text, at);
    if (!first) return -1;
    if (levels === 1 || first.char !== "\\") return put(first.char, first.end);
    const second = unescaped(text, first.end);
    if (second && ESCAPED[second.char] !== void 0) return put(ESCAPED[second.char], second.end);
    if (second?.char === "u") {
      let end = second.end;
      let digits = "";
      for (let i = 0; i < 4; i++) {
        const digit = unescaped(text, end);
        if (!digit || !HEX(digit.char.charCodeAt(0))) break;
        digits += digit.char;
        end = digit.end;
      }
      if (digits.length === 4) return put(String.fromCharCode(Number.parseInt(digits, 16)), end);
    }
    unit("\\", at, first.end);
    return first.end;
  }
});
var JSON_ESCAPE = jsonEscape(true);
var JSON_ESCAPE_QUOTED = jsonEscape(false);
var JSON_ESCAPE_ONCE = jsonEscape(false, 1);
function pythonEscapeAt(text, at, levels = 2) {
  if (text[at] !== "\\") return void 0;
  scanned.chars += Math.min(5, text.length - at);
  const from = levels === 2 && text[at + 1] === "\\" ? at + 2 : at + 1;
  if (text[from] === "'") return { char: "'", end: from + 1 };
  if (text[from] !== "x" || !HEX(text.charCodeAt(from + 1)) || !HEX(text.charCodeAt(from + 2))) return void 0;
  return { char: String.fromCharCode(Number.parseInt(text.slice(from + 1, from + 3), 16)), end: from + 3 };
}
var pythonEscape = (levels, json) => ({
  name: levels === 1 ? "python" : "python-twice",
  trigger: "\\",
  decode(text, at, unit) {
    const found = pythonEscapeAt(text, at, levels);
    if (!found) return json.decode(text, at, unit);
    unit(found.char, at, found.end);
    return found.end;
  }
});
var PYTHON_ESCAPE = pythonEscape(1, JSON_ESCAPE_ONCE);
var PYTHON_ESCAPE_TWICE = pythonEscape(2, JSON_ESCAPE_QUOTED);
var DECIMAL = only(DIGIT);
var NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\xA0", AMP: "&", LT: "<", GT: ">", QUOT: '"' };
function entityAt(text, at) {
  if (text[at] !== "&") {
    scanned.chars++;
    return void 0;
  }
  if (text[at + 1] !== "#") {
    scanned.chars += Math.min(6, text.length - at);
    for (let length = 2; length <= 4; length++) {
      const name = text.slice(at + 1, at + 1 + length);
      if (text[at + 1 + length] === ";" && Object.hasOwn(NAMED, name)) return { char: NAMED[name], end: at + 2 + length };
    }
    return void 0;
  }
  const hex = text[at + 2] === "x" || text[at + 2] === "X";
  const from = at + (hex ? 3 : 2);
  const digit = hex ? HEX : DECIMAL;
  const most = hex ? 6 : 7;
  let start = from;
  while (start < text.length && text.charCodeAt(start) === 48) start++;
  let end = start;
  while (end < text.length && end - start <= most && digit(text.charCodeAt(end))) end++;
  scanned.chars += end - at + 1;
  if (end === from || end - start > most) return void 0;
  const code = end === start ? 0 : Number.parseInt(text.slice(start, end), hex ? 16 : 10);
  if (code === 0 || code >= 55296 && code <= 57343 || code > 1114111) return void 0;
  return { char: String.fromCodePoint(code), end: text[end] === ";" ? end + 1 : end };
}
var ENTITY = {
  name: "entity",
  trigger: "&",
  decode(text, at, unit) {
    const found = entityAt(text, at);
    if (!found) return -1;
    for (let i = 0; i < found.char.length; i++) unit(found.char[i], at, found.end);
    return found.end;
  }
};
var PERCENT_BYTE = /%[0-9a-fA-F]{2}/;
var JSON_ESCAPED = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/;
var QUOTE_ESCAPED = /\\"|\\u00[2]2/;
var BACKSLASH_ESCAPED = /\\\\|\\u005[cC]/;
var PYTHON_ESCAPED = /\\(?:'|x[0-9a-fA-F]{2})/;
var ENTITY_START = /&(?:#|(?:amp|lt|gt|quot|apos|nbsp|AMP|LT|GT|QUOT);)/;
function familiesOf(text, needles) {
  scanned.chars += 9 * text.length;
  const ownBackslash = needles === void 0 || [...needles.plain, ...needles.joined ?? []].some((needle) => needle.includes("\\"));
  return { percent: PERCENT_BYTE.test(text), escape: JSON_ESCAPED.test(text), quoteEscape: QUOTE_ESCAPED.test(text), entity: ENTITY_START.test(text), plus: text.includes("+"), quote: text.includes('"'), apostrophe: text.includes("'"), deep: BACKSLASH_ESCAPED.test(text), python: PYTHON_ESCAPED.test(text), ownBackslash };
}
var viewSpec = (when, decoders, join) => ({
  when,
  decoders,
  special: new RegExp(`[\\s${decoders.map((decoder) => `\\${decoder.trigger}`).join("")}\\u0000-\\u0008\\u000e-\\u001f\\u007f-\\uffff]`, "g"),
  decoderAt: Array.from({ length: 128 }, (_, code) => decoders.find((decoder) => decoder.trigger.charCodeAt(0) === code)),
  ...join ? { join } : {}
});
var VIEWS = [
  viewSpec(() => true, []),
  viewSpec((has) => has.percent, [PERCENT]),
  viewSpec((has) => has.plus, [PERCENT, PLUS]),
  viewSpec((has) => has.escape && (!has.python || has.ownBackslash), [JSON_ESCAPE_QUOTED]),
  viewSpec((has) => has.python, [PYTHON_ESCAPE_TWICE]),
  viewSpec((has) => has.deep, [JSON_ESCAPE_ONCE]),
  viewSpec((has) => has.entity || has.quoteEscape || has.percent && has.escape, [PERCENT, JSON_ESCAPE, ENTITY]),
  viewSpec((has) => has.plus && (has.entity || has.escape), [PERCENT, PLUS, JSON_ESCAPE, ENTITY]),
  viewSpec((has) => has.quote, [PERCENT, JSON_ESCAPE, ENTITY], "nested"),
  viewSpec((has) => has.quote && has.plus, [PERCENT, PLUS, JSON_ESCAPE, ENTITY], "nested"),
  viewSpec((has) => has.quote, [JSON_ESCAPE_ONCE], "strings"),
  viewSpec((has) => has.quote && has.percent, [PERCENT, JSON_ESCAPE_ONCE], "strings"),
  viewSpec((has) => has.quote && has.plus, [PERCENT, PLUS, JSON_ESCAPE_ONCE], "strings"),
  viewSpec((has) => has.quote && has.deep, [JSON_ESCAPE_QUOTED], "strings"),
  viewSpec((has) => has.apostrophe, [JSON_ESCAPE_ONCE], "both"),
  viewSpec((has) => has.apostrophe && has.python, [PYTHON_ESCAPE], "quoted"),
  viewSpec((has) => has.apostrophe && has.quote, [PYTHON_ESCAPE_TWICE], "again")
];
var VIEW_COUNT = VIEWS.length;
var OPERATORS = /* @__PURE__ */ new Set(["+", "\\", "+\\"]);
var WORDY = /^[\p{L}\p{N}]$/u;
var WORD_CHAR = /^[\p{L}\p{N}_]$/u;
var ASCII_WORD = only("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_");
var STRING_PREFIXES = /* @__PURE__ */ new Set(["r", "u", "b", "f", "br", "rb", "fr", "rf", "ur"]);
var CASED_PREFIXES = /* @__PURE__ */ new Set(["N", "E", "X", "L", "u8"]);
var STRUCTURE = only("{}[],:");
var endsRun = (code, level) => code === 34 || level === 1 && code === 92 || isSpace(code) || STRUCTURE(code);
function latin1(text) {
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) > 255) return false;
  return true;
}
function unitAt(text, at, to, level) {
  if (level === 0 || text[at] !== "\\" || at + 1 >= to) {
    scanned.chars++;
    return { char: text[at], end: at + 1 };
  }
  const next = text[at + 1];
  if (next === "u" && at + 6 <= to) {
    scanned.chars += 6;
    let hex = true;
    for (let i = at + 2; i < at + 6; i++) hex &&= HEX(text.charCodeAt(i));
    if (hex) return { char: String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 6), 16)), end: at + 6 };
  }
  scanned.chars += 2;
  return { char: ESCAPED[next] ?? next, end: at + 2 };
}
function partsOf(text, from, to, level, out, kind = "nested", written, main = false) {
  let bare = -1;
  let differs = 0;
  let lone = "";
  let string = false;
  let operators = [];
  let last = "";
  let word = "";
  let digits = false;
  let beforeWord = "";
  const endBare = (end) => {
    if (bare >= 0) {
      const part = { from: bare, to: end, name: false };
      out.push(part);
      if (string && OPERATORS.has(lone)) operators.push(part);
      else [string, operators] = [false, []];
    }
    bare = -1;
  };
  for (let at = from; at < to; ) {
    const { char, end } = unitAt(text, at, to, level);
    const code = char.charCodeAt(0);
    let quote = char === '"';
    if (kind === "quoted" && char === "'" && main) quote = true;
    else if (kind === "quoted" && char === "'") {
      if (end < to) scanned.chars++;
      const prefix = word.length > 0 && word.length < 3 && (STRING_PREFIXES.has(word.toLowerCase()) || CASED_PREFIXES.has(word)) || word.length > 0 && digits && beforeWord === "#";
      quote = prefix || !(WORDY.test(last) && end < to && WORDY.test(text[end]));
      if (!quote) differs |= PAIRS;
    }
    if (kind === "quoted" && !main) {
      if (code < 128 ? ASCII_WORD(code) : WORD_CHAR.test(char)) {
        if (word === "") [beforeWord, digits] = [last, true];
        if (word.length < 3) word += char;
        digits &&= char >= "0" && char <= "9";
      } else word = "";
      last = char;
    }
    if (!quote) {
      if (isSpace(code)) endBare(at);
      else if (STRUCTURE(code)) {
        endBare(at);
        [string, operators] = [false, []];
      } else if (bare < 0) [bare, lone] = [at, char];
      else lone = lone.length === 1 ? lone + char : "";
      at = end;
      if (bare >= 0 && lone === "" && kind !== "quoted") {
        for (let code2 = text.charCodeAt(at); at < to && !endsRun(code2, level); code2 = text.charCodeAt(++at)) scanned.chars++;
      }
      continue;
    }
    endBare(at);
    const before = operators;
    [string, operators] = [true, []];
    let close = end;
    if (level === 0 && char === '"') {
      while (close < to) {
        const unit = text.charCodeAt(close);
        scanned.chars++;
        if (unit === 34) break;
        if (unit === 92 && close + 1 < to) {
          scanned.chars++;
          close += 2;
        } else close++;
      }
    } else while (close < to) {
      const inner = unitAt(text, close, to, level);
      if (inner.char === char) break;
      if (char === "'" && !main && (inner.char === "\n" || inner.char === "\r")) {
        differs |= PAIRS;
        break;
      }
      close = inner.char === "\\" && inner.end < to ? unitAt(text, inner.end, to, level).end : inner.end;
    }
    const after = close < to ? unitAt(text, close, to, level).end : to;
    let ahead = after;
    let next = "";
    while (ahead < to) {
      const unit = unitAt(text, ahead, to, level);
      if (!isSpace(unit.char.charCodeAt(0))) {
        next = unit.char;
        break;
      }
      ahead = unit.end;
    }
    if (next !== ":" && !main && before.length > 0) {
      for (const operator of before) operator.joins = true;
      differs |= OPERATES;
    }
    if (next === ":") out.push({ from: end, to: close, name: true });
    else if (level === 0 && kind === "nested") differs |= partsOf(text, end, close, 1, out, kind, void 0, main);
    else {
      out.push({ from: end, to: close, name: false });
      if (level === 0 && char === '"') written?.push([end, close]);
    }
    at = after;
  }
  endBare(to);
  return differs;
}
function joinOf(text, kind, cuts, main = false, propertyNamesOnly = false) {
  const parts = [];
  let differs;
  if (kind === "again") {
    const written = [];
    differs = partsOf(text, 0, text.length, 0, [], "quoted", written, main);
    for (const [start, end] of written) differs |= partsOf(text, start, end, 1, parts, "quoted", void 0, main);
  } else differs = partsOf(text, 0, text.length, 0, parts, kind, void 0, main);
  const pieces = [];
  const moved = [];
  let length = 0;
  const names = (part) => part.name;
  const passes = propertyNamesOnly ? [names] : [(part) => !part.name && !part.joins, names, () => true];
  if (!propertyNamesOnly && differs === OPERATES) passes.push((part) => !part.name);
  for (const pass of passes) {
    let cut = 0;
    for (const part of parts) {
      if (!pass(part)) continue;
      scanned.chars++;
      if (cuts) {
        while (cut < cuts.length && cuts[cut][1] <= part.from) {
          cut++;
          scanned.chars++;
        }
        for (let k = cut; k < cuts.length && cuts[k][0] < part.to; k++) {
          scanned.chars++;
          const start = Math.max(part.from, cuts[k][0]);
          const end = Math.min(part.to, cuts[k][1]);
          if (start < end) moved.push([length + start - part.from, length + end - part.from]);
        }
      }
      pieces.push(text.slice(part.from, part.to), " ");
      length += part.to - part.from + 1;
    }
    pieces.push(SEPARATOR);
    length++;
  }
  scanned.chars += length;
  return { text: pieces.join(""), ...cuts ? { cuts: moved } : {}, differs };
}
var OPERATES = 1;
var PAIRS = 2;
function bothOf(first, second) {
  const text = first.text + second.text;
  scanned.chars += text.length;
  const differs = first.differs | second.differs;
  if (!first.cuts || !second.cuts) return { text, differs };
  const at = first.text.length;
  return { text, cuts: [...first.cuts, ...second.cuts.map(([start, end]) => [at + start, at + end])], differs };
}
function viewOf(text, spec, cuts, separates = false, screen, ends, limit = Number.POSITIVE_INFINITY) {
  const squeezed = squeezeOnce();
  const out = [];
  const covered = [];
  let length = 0;
  let cut = 0;
  let marked = false;
  let units = 0;
  const record = [];
  const cover = (from, to) => {
    const last = covered.at(-1);
    if (last && last[1] === from) last[1] = to;
    else covered.push([from, to]);
  };
  const emitSlice = (from, to) => {
    if (to <= from) return;
    out.push(text.slice(from, to));
    if (ends) for (let k = from + 1; k <= to; k++) ends.push(k);
    if (cuts) {
      while (cut < cuts.length && cuts[cut][1] <= from) {
        cut++;
        scanned.chars++;
      }
      for (let k = cut; k < cuts.length && cuts[k][0] < to; k++) {
        scanned.chars++;
        const start = Math.max(from, cuts[k][0]);
        const end = Math.min(to, cuts[k][1]);
        if (start < end) cover(length + start - from, length + end - from);
      }
    }
    length += to - from;
  };
  const emit = (chars, from, to) => {
    if (!chars) return;
    out.push(chars);
    if (ends) for (let i = 0; i < chars.length; i++) ends.push(to);
    if (cuts) {
      while (cut < cuts.length && cuts[cut][1] <= from) {
        cut++;
        scanned.chars++;
      }
      if (cut < cuts.length && cuts[cut][0] <= from && to <= cuts[cut][1]) cover(length, length + chars.length);
    }
    length += chars.length;
  };
  let held;
  let group;
  const flushHeld = () => {
    if (held && !isSpace(held.char.charCodeAt(0))) emit(held.char, held.from, held.to);
    held = void 0;
  };
  const flushGroup = () => {
    if (!group) return;
    scanned.chars += 2 * group.chars.length;
    const made = squeezed(group.chars);
    const { lead } = group;
    const rest = lead ? squeezed(group.chars.slice(lead.char.length)) : "";
    if (lead && made === squeezed(lead.char) + rest) {
      held = lead;
      flushHeld();
      emit(rest, lead.to, group.to);
    } else emit(made, group.from, group.to);
    group = void 0;
  };
  const unit = (char, from, to) => {
    const code = char.charCodeAt(0);
    const index = units++;
    if (screen) {
      if (!screen.shown[index]) return;
    } else {
      if (isTerminal(code)) marked = true;
      record.push(char);
    }
    if (isControl(code) || char === SEPARATOR) return;
    if (code >= 128) {
      if (group) {
        group.chars += char;
        group.to = to;
      } else {
        group = held ? { chars: held.char + char, from: held.from, to, lead: held } : { chars: char, from, to };
        held = void 0;
      }
      return;
    }
    flushGroup();
    flushHeld();
    held = { char, from, to };
  };
  const special = new RegExp(spec.special.source, "g");
  let at = 0;
  while (at < text.length && !(ends && ends.length >= limit)) {
    special.lastIndex = at;
    const hit = special.exec(text);
    const stop = hit ? hit.index : text.length;
    scanned.chars += (hit ? stop + 1 : stop) - at;
    if (stop > at) {
      const index = units;
      units += stop - at;
      if (!screen) record.push(text.slice(at, stop));
      if (screen && screen.hiddenBefore[units] !== screen.hiddenBefore[index]) {
        scanned.chars += stop - at;
        for (let k = at; k < stop; k++) {
          if (!screen.shown[index + k - at]) continue;
          flushGroup();
          flushHeld();
          held = { char: text[k], from: k, to: k + 1 };
        }
      } else {
        flushGroup();
        flushHeld();
        emitSlice(at, stop - 1);
        held = { char: text[stop - 1], from: stop - 1, to: stop };
      }
    }
    if (!hit) break;
    const char = text[stop];
    let end = -1;
    for (const decoder of spec.decoders) if (decoder.trigger === char) end = decoder.decode(text, stop, unit);
    if (end >= 0) at = end;
    else if (char.charCodeAt(0) < 128 && isSpace(char.charCodeAt(0))) {
      BLANKS.lastIndex = stop;
      BLANKS.test(text);
      const run2 = BLANKS.lastIndex - stop;
      scanned.chars += run2;
      const index = units;
      units += run2;
      if (!screen) record.push(text.slice(stop, BLANKS.lastIndex));
      if (!screen || screen.hiddenBefore[units] - screen.hiddenBefore[index] < run2) {
        flushGroup();
        flushHeld();
        held = { char: text[BLANKS.lastIndex - 1], from: BLANKS.lastIndex - 1, to: BLANKS.lastIndex };
      }
      at = BLANKS.lastIndex;
    } else if (separates && char === SEPARATOR) {
      flushGroup();
      flushHeld();
      emit(char, stop, stop + 1);
      at = stop + 1;
    } else {
      unit(char, stop, stop + 1);
      at = stop + 1;
    }
  }
  flushGroup();
  flushHeld();
  if (!marked) return { text: out.join(""), covered };
  const recorded = record.join("");
  scanned.chars += recorded.length;
  return { text: out.join(""), covered, marked: recorded };
}
var isHigh = (code) => code >= 55296 && code <= 56319;
var isLow = (code) => code >= 56320 && code <= 57343;
var ZERO_WIDTH = /^(?![\u115f\u3164\uffa0])[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}]$/u;
var placeless = (code, char) => isControl(code) && !isTerminal(code) || code >= 9 && code <= 13 || code >= 160 && !isHigh(code) && !isLow(code) && ZERO_WIDTH.test(char);
var passedIn = (code, char, osc) => code === 24 || code === 26 || code === 27 || code === 155 || code === 156 || code === 157 || code === 32 || osc && code === 7 ? false : code < 32 || placeless(code, char);
function sequenceAt(units, intro, from) {
  let k = from;
  let backspaces = 0;
  let read = 0;
  let ranOut = false;
  const byte = (osc2) => {
    for (; k < units.end; k = units.next(k)) {
      read++;
      const code = units.code(k);
      if (!passedIn(code, units.char(k), osc2)) return code;
      if (code === 8) backspaces++;
    }
    ranOut = true;
    return -1;
  };
  const step = () => {
    k = units.next(k);
  };
  const aborts = (code) => code === 24 || code === 26;
  const csi = () => {
    let code = byte(false);
    while (code >= 48 && code <= 63) step(), code = byte(false);
    while (code >= 32 && code <= 47) step(), code = byte(false);
    if (code >= 160) while (code >= 160 || code >= 32 && code <= 63) step(), code = byte(false);
    return code >= 64 && code <= 126 || aborts(code);
  };
  const osc = () => {
    for (let code = byte(true); code >= 0; code = byte(true)) {
      if (code === 7 || code === 156 || aborts(code)) return true;
      if (code === 155 || code === 157) return false;
      step();
      if (code === 27) return byte(true) === 92;
    }
    return false;
  };
  let ended;
  if (intro === 155) ended = csi();
  else if (intro === 157) ended = osc();
  else {
    let code = byte(false);
    if (code === 91) step(), ended = csi();
    else if (code === 93) step(), ended = osc();
    else {
      while (code >= 32 && code <= 47) step(), code = byte(false);
      ended = code >= 48 && code <= 126 || aborts(code);
    }
  }
  scanned.chars += read + 1;
  return ended ? { end: units.next(k), backspaces } : ranOut ? "open" : void 0;
}
function textOf(text, spec, separates) {
  const squeezed = squeezeOnce();
  scanned.chars += text.length;
  const { decoderAt } = spec;
  const bytes = Buffer.allocUnsafe(text.length);
  const pieces = [];
  let count = 0;
  let marked = false;
  let held = -1;
  let group = "";
  const flushBytes = () => {
    if (count > 0) pieces.push(bytes.toString("latin1", 0, count));
    count = 0;
  };
  const flushGroup = () => {
    scanned.chars += group.length;
    const out = squeezed(group);
    const made = group.length;
    group = "";
    if (out.length <= made && latin1(out)) {
      for (let k = 0; k < out.length; k++) bytes[count++] = out.charCodeAt(k);
      return;
    }
    flushBytes();
    pieces.push(out);
  };
  const read = (code) => {
    if (code >= 128) {
      if (isControl(code) || code === 65535) {
        if (isTerminal(code)) marked = true;
        return;
      }
      if (group === "" && held >= 0) {
        if (!isSpace(held)) count--;
        group = String.fromCharCode(held);
      }
      held = -1;
      group += String.fromCharCode(code);
      return;
    }
    if (isControl(code)) {
      if (isTerminal(code)) marked = true;
      return;
    }
    if (group !== "") flushGroup();
    held = code;
    if (!isSpace(code)) bytes[count++] = code;
  };
  const unit = (char) => read(char.charCodeAt(0));
  for (let at = 0; at < text.length && !marked; ) {
    const code = text.charCodeAt(at);
    if (code > 32 && code < 127 && decoderAt[code] === void 0) {
      if (group !== "") flushGroup();
      held = code;
      bytes[count++] = code;
      at++;
      continue;
    }
    const end = code < 128 ? decoderAt[code]?.decode(text, at, unit) ?? -1 : -1;
    if (end >= 0) {
      at = end;
      continue;
    }
    if (separates && code === 65535) {
      if (group !== "") flushGroup();
      flushBytes();
      pieces.push(SEPARATOR);
      held = -1;
    } else read(code);
    at++;
  }
  if (marked) return void 0;
  if (group !== "") flushGroup();
  flushBytes();
  return pieces.length === 1 ? pieces[0] : pieces.join("");
}
function readingsOf(text, spec, cuts, separates) {
  const view = viewOf(text, spec, cuts, separates);
  if (!view.marked) return [view];
  return [view, viewOf(text, spec, cuts, separates, screenOf(view.marked))];
}
function screenOf(recorded, cut = false) {
  const units = recorded.length;
  const shown = new Uint8Array(units);
  const stack = [];
  let struckBefore = false;
  const strike = () => {
    const last = stack.pop();
    if (last === void 0) {
      struckBefore = true;
      return;
    }
    shown[last] = 0;
    if (isLow(recorded.charCodeAt(last)) && stack.at(-1) === last - 1 && isHigh(recorded.charCodeAt(last - 1))) shown[stack.pop()] = 0;
  };
  const read = { end: units, code: (at) => recorded.charCodeAt(at), char: (at) => recorded[at], next: (at) => at + 1 };
  for (let i = 0; i < units; ) {
    const code = recorded.charCodeAt(i);
    if (!isTerminal(code)) {
      shown[i] = 1;
      if (!placeless(code, recorded[i])) stack.push(i);
      i++;
      continue;
    }
    if (code === 8) strike();
    else if (code === 27 || code === 155 || code === 157) {
      const sequence = sequenceAt(read, code, i + 1);
      if (sequence === "open" && cut) break;
      if (sequence && sequence !== "open") {
        for (let n = 0; n < sequence.backspaces; n++) strike();
        i = sequence.end;
        continue;
      }
    }
    i++;
  }
  const hiddenBefore = new Int32Array(units + 1);
  for (let k = 0; k < units; k++) hiddenBefore[k + 1] = hiddenBefore[k] + (shown[k] ? 0 : 1);
  scanned.chars += 2 * units;
  return { shown, hiddenBefore, struckBefore };
}
function decoded(text, from, to, unit) {
  let ascii = true;
  for (let at = from + 1; at < to && ascii; at += 3) ascii = text.charCodeAt(at) < 56;
  if (ascii) {
    for (let at = from; at < to; at += 3) unit(String.fromCharCode(Number.parseInt(text.slice(at + 1, at + 3), 16)), at, at + 3);
    return;
  }
  scanned.chars += 3 * (to - from);
  const bytes = Buffer.from(text.slice(from, to).replaceAll("%", ""), "hex");
  const whole = bytes.toString("utf8");
  const pieces = [];
  for (let k = 0; k < bytes.length; ) {
    const lead = bytes[k];
    const size = Math.min(bytes.length - k, lead < 128 ? 1 : lead >> 5 === 6 ? 2 : lead >> 4 === 14 ? 3 : lead >> 3 === 30 ? 4 : 1);
    pieces.push([bytes.subarray(k, k + size).toString("utf8"), from + 3 * k, from + 3 * (k + size)]);
    k += size;
  }
  if (pieces.map(([chars]) => chars).join("") === whole) {
    for (const [chars, start, end] of pieces) for (const char of chars) for (let i = 0; i < char.length; i++) unit(char[i], start, end);
  } else for (let i = 0; i < whole.length; i++) unit(whole[i], from, to);
}
function flatOf(view) {
  scanned.chars += view.text.length + view.covered.length;
  if (!view.covered.length) return { text: view.text.replace(SEPARATORS, ""), covered: [] };
  const parts = [];
  const kept = new Int32Array(view.text.length + 1);
  let from = 0;
  let count = 0;
  for (let i = 0; i < view.text.length; i++) {
    kept[i] = count;
    if (isSeparator(view.text.charCodeAt(i))) {
      if (i > from) parts.push(view.text.slice(from, i));
      from = i + 1;
    } else count++;
  }
  kept[view.text.length] = count;
  if (view.text.length > from) parts.push(view.text.slice(from));
  const covered = [];
  for (const [start, end] of view.covered) {
    const [a, b] = [kept[start], kept[end]];
    if (a >= b) continue;
    const last = covered.at(-1);
    if (last && last[1] === a) last[1] = b;
    else covered.push([a, b]);
  }
  return { text: parts.join(""), covered };
}
function coveringFrom(covered, from, start) {
  let last = from;
  let step = 1;
  let after = covered.length;
  for (let probe = from + 1; probe < covered.length; probe = last + step) {
    scanned.chars++;
    if (covered[probe][0] > start) {
      after = probe;
      break;
    }
    last = probe;
    step *= 2;
  }
  let lo = last + 1;
  let hi = after - 1;
  while (lo <= hi) {
    scanned.chars++;
    const mid = lo + hi >> 1;
    if (covered[mid][0] <= start) [last, lo] = [mid, mid + 1];
    else hi = mid - 1;
  }
  return last;
}
function holdsIn(view, covered, needles) {
  for (const needle of maybeIn(view, needles)) {
    if (!needle) continue;
    if (!covered) {
      if (find(view, needle, 0) >= 0) return true;
      continue;
    }
    let stretch = -1;
    for (let at = find(view, needle, 0); at >= 0; at = find(view, needle, at + 1)) {
      stretch = coveringFrom(covered, stretch, at);
      if (stretch < 0 || covered[stretch][1] < at + needle.length) return true;
    }
  }
  return false;
}
function holds(text, needles, { fold = true, cuts, separated = false, propertyNamesOnly = false } = {}) {
  const folds = fold ? needles.folds : [];
  if (!needles.plain.length && !needles.hexes.length && !folds.length) return false;
  const has = familiesOf(text, needles);
  let source;
  const joinText = () => {
    if (source === void 0) {
      scanned.chars += text.length;
      source = !separated && text.includes(SEPARATOR) ? text.replaceAll(SEPARATOR, "\0") : text;
    }
    return source;
  };
  const joins = /* @__PURE__ */ new Map();
  const joinFor = (kind, main = false) => {
    const key = main ? `${kind} main` : kind;
    let join = joins.get(key);
    if (!join) joins.set(key, join = kind === "both" ? bothOf(joinFor("quoted", main), joinFor("again", main)) : joinOf(joinText(), kind, cuts, main, propertyNamesOnly));
    return join;
  };
  let textFirst = true;
  for (const spec of VIEWS) {
    if (propertyNamesOnly && !spec.join || !spec.when(has)) continue;
    const join = spec.join ? joinFor(spec.join) : void 0;
    const reads = !join ? [void 0] : [join, ...(spec.join === "both" ? ["quoted", "again"] : [spec.join]).filter((kind) => joinFor(kind).differs & PAIRS).map((kind) => joinFor(kind, true))];
    for (const read of reads) {
      const [from, spans, separates] = read ? [read.text, read.cuts, true] : [text, cuts, separated];
      if (textFirst) {
        const shown = textOf(from, spec, separates);
        if (shown !== void 0) {
          if (!holdsView({ text: shown, covered: [] }, spec, false)) continue;
          if (!spans?.length) return true;
        }
        textFirst = false;
      }
      for (const view of readingsOf(from, spec, spans, separates)) if (holdsView(view, spec, cuts !== void 0)) return true;
    }
  }
  return false;
  function holdsView(view, spec, covers) {
    const covered = covers ? view.covered : void 0;
    if (holdsIn(view.text, covered, needles.plain)) return true;
    if (spec.join && needles.joined?.length && holdsIn(view.text, covered, needles.joined)) return true;
    if (!needles.hexes.length && !folds.length) return false;
    scanned.chars += view.text.length;
    const lower = { text: asciiLower(view.text), covered: view.covered };
    if (holdsIn(lower.text, covered, needles.hexes)) return true;
    if (!folds.length) return false;
    const flat = flatOf(lower);
    return holdsIn(flat.text, covers ? flat.covered : void 0, folds);
  }
}
function cutSpans(text, needles, shapes, held = []) {
  const lower = lowered(text);
  const found = held.map(([start, end]) => [start, end]);
  for (const form of maybeIn(text, needles.forms)) places(text, form, found);
  if (needles.hexes.length) for (const hex of maybeIn(lower(), needles.hexes)) places(lower(), hex, found);
  let credentials;
  for (const shape of shapes) {
    const spans = shape.credential ? (credentials ??= credentialSpans(text)).get(shape.credential) ?? [] : spansOf(text, lower, shape);
    for (const span of spans) found.push(span);
  }
  if (needles.folds.length) foldSpans(text, needles.folds, found);
  return merged(found);
}
function planCut(text, needles, shapes, held = []) {
  const spans = cutSpans(text, needles, shapes, held);
  if (holds(text, needles, { cuts: spans })) return "whole";
  const out = spans.length ? cutAt(text, spans) : text;
  if (spans.length && (holds(out, needles) || shapeKinds(out, shapes).length > 0)) return "whole";
  return { spans, out };
}

// redact/secrets.ts
var LEARNED_SHAPES = [...SECRET_SHAPES, ...MONEY_SHAPES];
var PRINT_MAX = 4096;
function redactSecrets(text, values, max = PRINT_MAX, held = []) {
  return redactWith(text, values, max, SECRET_SHAPES, held);
}
function redactLearned(text, values, max = PRINT_MAX) {
  return redactWith(text, values, max, LEARNED_SHAPES);
}
function cutSecrets(text, values, max = PRINT_MAX) {
  if (Buffer.byteLength(text) > max) return "whole";
  return planCut(text, derivedOf(values), SECRET_SHAPES);
}
function valueLeft(text, values, cuts) {
  const needles = derivedOf(values);
  return holds(text, needles, { cuts: cuts ?? cutSpans(text, needles, SECRET_SHAPES) });
}
function redactWith(text, values, max, shapes, held = []) {
  if (Buffer.byteLength(text) > max) return "[redacted]";
  const cut = planCut(text, derivedOf(values), shapes, held);
  return cut === "whole" ? "[redacted]" : cut.out;
}
var DERIVED = /* @__PURE__ */ new WeakMap();
var derivations = { count: 0 };
function derivedOf(values) {
  const kept = DERIVED.get(values);
  if (kept && kept.values.length === values.length && kept.values.every((value, at) => value === values[at])) return kept.derived;
  derivations.count++;
  const held = values.filter((v) => v.length > 0);
  const fields = held.map(heldFields);
  const strings = fields.flatMap((of) => of ?? []);
  const whole = [...held, ...strings];
  const given = withPathSpellings(whole);
  const needles = new Map(given.filter(longEnough).map((v) => [v, needlesOf(v)]));
  const parts = [...new Set([...held.filter((_, at) => fields[at] === void 0), ...strings].flatMap(partsOf2))];
  const derived = {
    forms: [...new Set([...given.flatMap((v) => {
      const of = needles.get(v);
      return [v, asJson(v), ...of ? [...of.plain, ...percentForms(v)] : []];
    }), ...parts].filter((form) => form.length > 0))],
    hexes: [...needles.values()].map((of) => of.hex),
    folds: [...needles.values()].flatMap((of) => of.folded),
    plain: [.../* @__PURE__ */ new Set([...[...needles.values()].flatMap((of) => of.plain), ...parts.map(squeeze)])],
    joined: [...new Set([...needles.keys()].filter((v) => JOIN_DROPS.test(v)).map((v) => squeeze(v).replace(JOIN_DROPPED, "")).filter(longEnough))]
  };
  DERIVED.set(values, { values: [...values], derived });
  return derived;
}
var heldNeedles = (values) => derivedOf(values);
var MIN_SECRET = 8;
function base64Needles(secret) {
  const out = /* @__PURE__ */ new Set();
  for (let offset = 0; offset < 3; offset++) {
    const encoded = Buffer.concat([Buffer.alloc(offset), secret]).toString("base64");
    const needle = encoded.slice(Math.ceil(8 * offset / 6), Math.floor(8 * (offset + secret.length) / 6));
    out.add(needle);
    out.add(needle.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...out];
}
var asJson = (value) => JSON.stringify(value).slice(1, -1);
var tidied = (value) => {
  let path = value;
  for (let before = ""; before !== path; ) {
    before = path;
    path = path.replace(/\/{2,}/g, "/").replace(/\/\.(?=\/|$)/g, "").replace(/^\.\//, "").replace(/^\//, "").replace(/\/$/, "");
  }
  return path;
};
var pathSpellings = (value) => {
  const tidy = tidied(value);
  const out = /* @__PURE__ */ new Set([tidy]);
  for (let resolved = tidied(posix.normalize(tidy)); ; ) {
    out.add(resolved);
    const next = tidied(resolved.replace(/^\.\.(?:\/|$)/, ""));
    if (next === resolved) break;
    resolved = next;
  }
  out.delete(value);
  return [...out].filter(longEnough);
};
var percentForms = (value) => {
  let forms;
  try {
    const upper = encodeURIComponent(value);
    forms = [upper, upper.replace(/%[0-9A-F]{2}/g, (byte) => byte.toLowerCase()), encodeURI(value)];
  } catch {
    return [];
  }
  return [...new Set(forms)].filter((form) => form !== value);
};
var withPathSpellings = (values) => [...new Set(values.flatMap((value) => [value, ...pathSpellings(value)]))];
var SEPARATORS2 = /[-_:.]/g;
var FOLD_MIN = 16;
var folded = (text) => text.toLowerCase().replace(SEPARATORS2, "");
function foldedOf(value) {
  const out = /* @__PURE__ */ new Set();
  for (const run2 of value.match(/[0-9a-f_:.-]+/gi) ?? []) {
    const digits = folded(run2);
    if (digits.length >= FOLD_MIN && 2 * run2.length >= value.length) out.add(digits);
  }
  return [...out];
}
function needlesOf(value) {
  const raw = Buffer.from(value, "utf8");
  return { plain: [.../* @__PURE__ */ new Set([squeeze(value), squeeze(asJson(value)), ...base64Needles(raw)])], hex: raw.toString("hex"), folded: foldedOf(value) };
}
var longEnough = (value) => [...value].length >= MIN_SECRET;
var JOIN_DROPS = /[,:]/;
var JOIN_DROPPED = /[,:]/g;
var LINE_MIN = 40;
var ARMOR_BEGIN = /^-----BEGIN [^-]*-----$/;
var ARMOR_END = /^-----END [^-]*-----$/;
function partsOf2(value) {
  const lines = value.split(/\r\n|\r|\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length < 2) return [];
  const armored = ARMOR_END.test(lines.at(-1));
  const body = lines.slice(ARMOR_BEGIN.test(lines[0]) ? 1 : 0, armored ? -1 : lines.length);
  const parts = [...body.filter((line) => line.length >= LINE_MIN), body.join("")];
  const last = body.at(-1);
  if (armored && last !== void 0 && last.length >= MIN_SECRET && last.length < LINE_MIN) {
    const end = lines.at(-1);
    const endAt = value.lastIndexOf(end);
    parts.push(value.slice(value.lastIndexOf(last, endAt), endAt + end.length));
  }
  return parts.filter(longEnough);
}
function secretName(name) {
  const flat = name.toLowerCase().replace(/[-_.\s]/g, "");
  if (/(?:uri|url|id|type|email|endpoint|expiry|expires|pagetoken|nexttoken)$/.test(flat) || flat.includes("public")) return false;
  return /secret|password|passwd|token|private|credential|apikey/.test(flat) || flat.endsWith("key") || CREDENTIAL_NAMES.has(name.toLowerCase());
}
var JWK_PRIVATE = /* @__PURE__ */ new Set(["d", "p", "q", "dp", "dq", "qi", "k"]);
function heldFields(value) {
  const head = value.trimStart()[0];
  if (head !== "{" && head !== "[") return void 0;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return void 0;
  }
  const out = [];
  const stack = [[parsed, void 0, false]];
  for (let next = stack.pop(); next !== void 0; next = stack.pop()) {
    const [node, key, jwk] = next;
    if (typeof node === "string") {
      if (/[\r\n]/.test(node) || key !== void 0 && (secretName(key) || jwk && JWK_PRIVATE.has(key))) out.push(node.trim());
    } else if (Array.isArray(node)) for (const item of node) stack.push([item, void 0, false]);
    else if (node !== null && typeof node === "object") {
      const kty = typeof node.kty === "string";
      for (const [name, item] of Object.entries(node)) stack.push([item, name, kty]);
    }
  }
  return out.filter(longEnough);
}
function valueMatcher(values, { fold = true, separated = false } = {}) {
  const needles = derivedOf(values);
  return (text) => holds(text, needles, { fold, separated });
}

// before-entry.ts
function placesOf(text, form) {
  const out = [];
  if (!form) return out;
  for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) out.push({ start: at, end: at + form.length });
  return out;
}
function heldSpans(text, values) {
  const needles = heldNeedles(values);
  return [...cutSpans(text, needles, []), ...blankSplitPlaces(text, needles.forms)];
}
var BLANK_RANGES = [[9, 13], [32, 32], [160, 160], [5760, 5760], [8192, 8202], [8232, 8233], [8239, 8239], [8287, 8287], [12288, 12288], [65279, 65279]];
var BLANK = new Uint8Array(65536);
for (const [first, last] of BLANK_RANGES) BLANK.fill(1, first, last + 1);
var isBlankCode = (code) => BLANK[code] === 1;
var escaped = (code) => `\\u${code.toString(16).padStart(4, "0")}`;
var EVERY_BLANK = new RegExp(`[${BLANK_RANGES.map(([first, last]) => first === last ? escaped(first) : `${escaped(first)}-${escaped(last)}`).join("")}]`, "g");
function blankRuns(text, start, last) {
  let runs = 0;
  for (let at = start + 1; at <= last; at++) if (isBlankCode(text.charCodeAt(at)) && !isBlankCode(text.charCodeAt(at - 1))) runs++;
  return runs;
}
var SPLITTABLE = /* @__PURE__ */ new WeakMap();
var splittable = (forms) => {
  let kept = SPLITTABLE.get(forms);
  if (!kept) SPLITTABLE.set(forms, kept = forms.filter((form) => form.length >= MIN_SECRET && ![...form].some((c) => isBlankCode(c.charCodeAt(0)))));
  return kept;
};
function blankSplitPlaces(text, forms) {
  const looked = splittable(forms);
  if (!looked.length) return [];
  let count = 0;
  for (let at = 0; at < text.length; at++) if (isBlankCode(text.charCodeAt(at))) count++;
  if (!count) return [];
  const blanks = new Int32Array(count);
  for (let at = 0, next = 0; at < text.length; at++) if (isBlankCode(text.charCodeAt(at))) blanks[next++] = at;
  const squeezed = text.replace(EVERY_BLANK, "");
  const offsetOf = (k) => {
    let low = 0;
    let high = blanks.length;
    while (low < high) {
      const mid = low + high >> 1;
      if (blanks[mid] - mid <= k) low = mid + 1;
      else high = mid;
    }
    return k + low;
  };
  const out = [];
  for (const form of maybeIn(squeezed, looked)) {
    for (const { start: at, end } of placesOf(squeezed, form)) {
      const start = offsetOf(at);
      const last = offsetOf(end - 1);
      if (last - start + 1 > form.length && blankRuns(text, start, last) === 1) out.push([start, last + 1]);
    }
  }
  return out;
}
function withHeldValues(cut, heldValues) {
  return Object.defineProperty(cut, "heldValues", { value: heldValues, enumerable: false });
}
function requestCut(redact, options = {}) {
  const keep = options.keep !== false;
  const throws = options.left === "throw";
  const budgetOf = options.readBudget ?? (() => READ_BUDGET);
  let values = [];
  let shortest = Infinity;
  let left = () => false;
  const kept = /* @__PURE__ */ new Map();
  let keptChars = 0;
  const ready = (now) => {
    if (now.length === values.length && now.every((value, at) => value === values[at])) return;
    values = [...now];
    kept.clear();
    keptChars = 0;
    const needles = heldNeedles(values);
    left = valueMatcher(values);
    shortest = shortestForm(needles);
  };
  return (text) => {
    if (!text) return text;
    const now = redact.heldValues?.();
    if (now === void 0) {
      const whole = redact(text);
      if (throws && whole !== text) throw new HeldLeft();
      return whole;
    }
    ready(now);
    if (values.length === 0 || text.length < shortest) return text;
    const known = kept.get(text);
    if (known !== void 0) return known;
    const cut = cutOf(text, values, left, binaryMinOf(shortest), budgetOf(text.length));
    if (cut === void 0 && throws) throw new HeldLeft();
    const out = cut ?? "[redacted]";
    if (keep && text.length >= CUT_KEPT_MIN && text.length <= CUT_KEPT_CHARS) {
      kept.set(text, out);
      keptChars += text.length;
      for (const [old] of kept) {
        if (keptChars <= CUT_KEPT_CHARS) break;
        kept.delete(old);
        keptChars -= old.length;
      }
    }
    return out;
  };
}
function cutOf(text, values, left, binaryMin, budget) {
  if (escapesOver(text, PERCENT_CAP)) return void 0;
  const spans = merged(heldSpans(text, values));
  const cut = spans.length ? cutAt(text, spans) : text;
  if (left(cut)) return void 0;
  const reads = decodedReads(cut, budget, binaryMin);
  return reads === void 0 || reads.some(left) ? void 0 : cut;
}
var PERCENT_CAP = 262144;
var READ_BUDGET = 1e6;
var fileReadBudget = (length) => READ_BUDGET + 8 * length;
var PIECE_MIN = MIN_SECRET;
var BINARY_PIECE_MIN = 16;
var shortestForm = (needles) => Math.min(...[...needles.forms, ...needles.hexes, ...needles.folds].filter(Boolean).map((form) => form.length));
var binaryMinOf = (shortest) => Math.max(PIECE_MIN, Math.min(BINARY_PIECE_MIN, shortest));
var BASE64_MIN = 12;
function escapesOver(text, cap) {
  let count = 0;
  for (let at = text.indexOf("%"); at !== -1; at = text.indexOf("%", at + 1)) {
    if (hexDigit(text.charCodeAt(at + 1)) >= 0 && hexDigit(text.charCodeAt(at + 2)) >= 0 && ++count > cap) return true;
  }
  return false;
}
function hexDigit(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}
var base64Char = (code) => code >= 65 && code <= 90 || code >= 97 && code <= 122 || code >= 48 && code <= 57 || code === 43 || code === 47 || code === 45 || code === 95;
function percentDecoded(text) {
  const parts = [];
  let from = 0;
  for (let at = text.indexOf("%"); at !== -1; ) {
    const bytes = [];
    let end = at;
    for (; ; ) {
      if (text.charCodeAt(end) !== 37) break;
      const high = hexDigit(text.charCodeAt(end + 1));
      const low = hexDigit(text.charCodeAt(end + 2));
      if (high < 0 || low < 0) break;
      bytes.push(high * 16 + low);
      end += 3;
    }
    if (bytes.length) {
      const run2 = Buffer.from(bytes);
      parts.push(text.slice(from, at), isUtf8(run2) ? run2.toString("utf8") : `
${asciiRuns(run2, PIECE_MIN)}
`);
      from = end;
    }
    at = text.indexOf("%", Math.max(end, at + 1));
  }
  if (!parts.length) return void 0;
  parts.push(text.slice(from));
  return parts.join("");
}
function base64Decoded(text, binaryMin) {
  const out = [];
  const { length } = text;
  let at = 0;
  while (at < length) {
    if (!base64Char(text.charCodeAt(at))) {
      at++;
      continue;
    }
    let end = at;
    let wrapped = false;
    for (; ; ) {
      while (end < length && base64Char(text.charCodeAt(end))) end++;
      const next = text.charCodeAt(end) === 13 && text.charCodeAt(end + 1) === 10 ? end + 2 : text.charCodeAt(end) === 10 ? end + 1 : -1;
      if (next === -1 || !base64Char(text.charCodeAt(next))) break;
      wrapped = true;
      end = next;
    }
    if (end - at >= BASE64_MIN) {
      const run2 = wrapped ? text.slice(at, end).replace(/[\r\n]/g, "") : text.slice(at, end);
      for (let offset = 0; offset < 4; offset++) {
        const piece = readable(Buffer.from(offset ? run2.slice(offset) : run2, "base64"), binaryMin);
        if (piece) out.push(piece);
      }
    }
    at = end;
  }
  return out.length ? out.join("\n") : void 0;
}
function readable(bytes, binaryMin) {
  return isUtf8(bytes) ? piecesOf(bytes.toString("utf8")) : asciiRuns(bytes, binaryMin);
}
function asciiRuns(bytes, min) {
  const pieces = [];
  let from = 0;
  for (let at = 0; at <= bytes.length; at++) {
    const byte = at < bytes.length ? bytes[at] : 0;
    if (byte === 9 || byte === 10 || byte === 13 || byte >= 32 && byte < 127) continue;
    if (at - from >= min) pieces.push(bytes.toString("latin1", from, at));
    from = at + 1;
  }
  return pieces.join("\n");
}
function piecesOf(text) {
  const pieces = [];
  let from = 0;
  for (let at = 0; at <= text.length; at++) {
    const code = at < text.length ? text.charCodeAt(at) : 0;
    if (code === 9 || code === 10 || code === 13 || code >= 32 && code !== 127) continue;
    if (at - from >= PIECE_MIN) pieces.push(from === 0 && at === text.length ? text : text.slice(from, at));
    from = at + 1;
  }
  return pieces.join("\n");
}
function decodedReads(text, budget = READ_BUDGET, binaryMin = BINARY_PIECE_MIN) {
  const seen = /* @__PURE__ */ new Set([text]);
  let spent = 0;
  let level = [text];
  while (level.length > 0) {
    const next = [];
    for (const read of level) {
      for (const decoded2 of [percentDecoded(read), base64Decoded(read, binaryMin)]) {
        if (decoded2 === void 0 || seen.has(decoded2)) continue;
        spent += decoded2.length;
        if (spent > budget) return void 0;
        seen.add(decoded2);
        next.push(decoded2);
      }
    }
    level = next;
  }
  seen.delete(text);
  return [...seen];
}
var HeldLeft = class extends Error {
  constructor() {
    super("the text holds a value the runner keeps secret in a form that can't be cut where it stands");
    this.name = "HeldLeft";
  }
};
function bytesHold(redact) {
  const known = redact.heldValues;
  if (known === void 0) return (latin12) => redact(latin12) !== latin12;
  return (latin12) => {
    const values = known();
    if (values.length === 0) return false;
    const spelled = values.map((value) => Buffer.from(value, "utf8").toString("latin1"));
    if (heldSpans(latin12, [.../* @__PURE__ */ new Set([...values, ...spelled])]).length > 0) return true;
    const wide = values.flatMap((value) => {
      const le = Buffer.from(value, "utf16le");
      return [le.toString("latin1"), Buffer.from(le).swap16().toString("latin1")];
    });
    if (wide.some((form) => latin12.includes(form))) return true;
    const plain = [.../* @__PURE__ */ new Set([...values, ...spelled])];
    const reads = decodedReads(latin12, fileReadBudget(latin12.length), binaryMinOf(shortestForm(heldNeedles(values))));
    return reads === void 0 || reads.some((read) => heldSpans(read, plain).length > 0);
  };
}
var redactorOf = (values) => withHeldValues((text) => text, () => values);
export {
  HeldLeft,
  PERCENT_CAP,
  READ_BUDGET,
  bytesHold,
  cutSecrets,
  decodedReads,
  fileReadBudget,
  heldNeedles,
  heldSpans,
  maybeIn,
  redactLearned,
  redactSecrets,
  redactorOf,
  requestCut,
  valueLeft,
  valueMatcher
};
