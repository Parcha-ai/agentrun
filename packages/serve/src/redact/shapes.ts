type Prefix = {
  readonly id: string;
  readonly prefixes: readonly string[];
};

type ReleaseBoundary = "format" | RegExp | { readonly off: string };
type ReleaseChecks = {
  readonly source: ReleaseBoundary;
  readonly archive: ReleaseBoundary;
  readonly console: ReleaseBoundary;
};

type Scanned = Prefix & {
  readonly kind: "format";
  readonly name: string;
  readonly display?: true;
  readonly release?: Partial<ReleaseChecks>;
};

type PrefixRun = Scanned & {
  readonly scan: "run";
  readonly chars: "alnum" | "word" | "part" | "alnum-dash";
  readonly min: number;
  readonly nonAlnumStart?: true;
};

type PrefixFixed = Scanned & {
  readonly scan: "fixed";
  readonly chars: "upper-digit" | "part";
  readonly count: number;
};

export type NamedFormat =
  | "private-key-block" | "agentrun-api-key" | "jwt" | "webhook-secret"
  | "url-password" | "bearer-token" | "url-credential";

type Named = Scanned & {
  readonly scan: "named";
  readonly id: NamedFormat;
  readonly cut?: "label";
  readonly ci?: true;
};

type Credential = Scanned & {
  readonly scan: "credential";
  readonly tail: RegExp;
  readonly look: number;
  readonly body?: "alnum" | "base64" | "dotted" | "signed";
  readonly extend?: "part";
  readonly sharePatternName?: string;
};

type DisplayOnly = Prefix & {
  readonly kind: "format";
  readonly scan: "display";
  readonly display: true;
};

type ReleaseOnly = {
  readonly kind: "release";
  readonly id: "aws-secret-access-key" | "quoted-credential-assignment";
  readonly name: string;
  readonly scan: "release";
  readonly pattern: RegExp;
  readonly release?: Partial<ReleaseChecks>;
};

type Money = Prefix & {
  readonly kind: "money";
  readonly scan: "word";
  readonly name: string;
  readonly pattern: RegExp;
  readonly head: number;
  readonly digits?: true;
};

type FormatRow = PrefixRun | PrefixFixed | Named | Credential | DisplayOnly;

export type ShapeRow = FormatRow | ReleaseOnly | Money;

const FORMAT = "format" as const;
const ALL_FORMAT = { source: FORMAT, archive: FORMAT, console: FORMAT } as const;
const NO_SOURCE = { source: { off: "source fixtures and documentation" }, archive: FORMAT, console: FORMAT } as const;
const OFF_ALL = { source: { off: "covered by this family's combined release pattern" }, archive: { off: "covered by this family's combined release pattern" }, console: { off: "covered by this family's combined release pattern" } } as const;

/** In matcher order. A display prefix is public format text that can appear in a cut description. */
export const SHAPE_ROWS: readonly ShapeRow[] = [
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
  { kind: "format", id: "url-password", name: "URL with a password", prefixes: ["://"], scan: "named", cut: "label", release: { source: /(?:https?:\/\/[^\s/:]+:[^\s/@]+@|\b[A-Za-z][A-Za-z0-9+.-]*:\/\/(?!\[)[^\s"'`<>\/${}:@]+:(?:(?!\$\{)[^\s"'`<>\/{}@])+@)/, archive: /https?:\/\/[^\s/:]+:[^\s/@]+@/, console: /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>/:@]+:[^\s"'`<>/@]+@/i } },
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
    kind: "release", id: "aws-secret-access-key", name: "AWS secret access key", scan: "release",
    pattern: /\baws_secret_access_key\s*[:=]\s*["'][A-Za-z0-9/+=]{40}["']/i,
    release: ALL_FORMAT,
  },
  {
    kind: "release", id: "quoted-credential-assignment", name: "quoted credential assignment", scan: "release",
    pattern: /\b(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[=:]\s*["'][A-Za-z0-9_./+=-]{24,}["']/i,
    release: {
      source: /(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[=:]\s*["'][^"'\n]{8,}["']/i,
      archive: /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["'][A-Za-z0-9_./+=-]{24,}["']/i,
      console: FORMAT,
    },
  },

  // Learning-only numbers take their meaning from the words before them.
  // Account numbers have at least six digits. A count before the word, a date, a year, or a card's last four stays.
  {
    kind: "money", id: "bank-account-number", name: "bank account number", prefixes: ["bank", "account", "acct", "a/c"], scan: "word", head: 40, digits: true,
    pattern: /\b(?:bank\s{1,3})?(?:account|acct|a\/c)(?:\s{1,3}(?:number|no\.?|num))?\s{0,3}(?:#|:|\bis\b)?\s{0,3}(?!\d{4}-\d{2}-\d{2}\b)\d(?:[ -]?\d){5,}/,
  },
  {
    // An IBAN has two letters, two check digits, then ten to thirty letters or digits.
    kind: "money", id: "iban", name: "IBAN", prefixes: ["iban"], scan: "word", head: 80,
    pattern: /\bIBAN\s{0,3}(?:#|:|\bis\b)?\s{0,3}[A-Z]{2}\d{2}(?:\s?[A-Z0-9]){10,30}/,
  },
  {
    // The name ends at a word boundary so a UUID's last group cannot read as an ABA number.
    kind: "money", id: "routing-number", name: "routing number", prefixes: ["routing", "aba"], scan: "word", head: 40,
    pattern: /\b(?:routing|ABA)\b(?:\s{1,3}(?:number|no\.?|num))?\s{0,3}(?:#|:|\bis\b)?\s{0,3}\d{9}\b/,
  },
  {
    // A UK sort code has three pairs of digits.
    kind: "money", id: "sort-code", name: "sort code", prefixes: ["sort"], scan: "word", head: 40,
    pattern: /\bsort\s{1,3}code\s{0,3}(?:#|:|\bis\b)?\s{0,3}\d{2}[- ]?\d{2}[- ]?\d{2}\b/,
  },
];

/** The more specific spelling comes first when public prefixes overlap. */
export const DISPLAY_PREFIXES = SHAPE_ROWS
  .filter((row): row is FormatRow => row.kind === "format" && row.display === true)
  .flatMap((row) => row.prefixes)
  .sort((a, b) => b.length - a.length);

export const CREDENTIAL_FORMATS = SHAPE_ROWS.filter((row): row is Credential => row.scan === "credential");

export function literalPrefixes(prefixes: readonly string[]): string {
  return prefixes.map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

/** These share rules keep their original boundaries and precedence. */
export const SHARE_FORMATS = CREDENTIAL_FORMATS.flatMap(({ id, prefixes, tail, sharePatternName }) => {
  if (!sharePatternName) return [];
  const starts = literalPrefixes(prefixes);
  return [{ id, patternName: sharePatternName, pattern: new RegExp(`(?:${starts})${tail.source.slice(1)}`, "g") }];
});
