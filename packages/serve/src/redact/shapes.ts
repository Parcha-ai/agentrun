type Prefix = {
  readonly id: string;
  readonly prefixes: readonly string[];
};

type Scanned = Prefix & {
  readonly kind: "format";
  readonly name: string;
  readonly display?: true;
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

type ShareFormat = Prefix & {
  readonly kind: "format";
  readonly scan: "share";
  readonly display: true;
  readonly patternName: string;
  readonly pattern: RegExp;
};

type DisplayOnly = Prefix & {
  readonly kind: "format";
  readonly scan: "display";
  readonly display: true;
};

type Money = Prefix & {
  readonly kind: "money";
  readonly scan: "word";
  readonly name: string;
  readonly pattern: RegExp;
  readonly head: number;
  readonly digits?: true;
};

export type ShapeRow = PrefixRun | PrefixFixed | Named | ShareFormat | DisplayOnly | Money;

/** In matcher order. A display prefix is public format text that can appear in a cut description. */
export const SHAPE_ROWS: readonly ShapeRow[] = [
  { kind: "format", id: "aws-access-key", name: "AWS access key id", prefixes: ["AKIA", "ASIA"], scan: "fixed", chars: "upper-digit", count: 16, display: true },
  { kind: "format", id: "google-api-key", name: "Google API key", prefixes: ["AIza"], scan: "fixed", chars: "part", count: 35, display: true },
  { kind: "format", id: "private-key-block", name: "private key block", prefixes: ["-----BEGIN"], scan: "named", display: true },
  { kind: "format", id: "github-token", name: "GitHub token", prefixes: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], scan: "run", chars: "alnum", min: 30, display: true },
  { kind: "format", id: "github-token", name: "GitHub token", prefixes: ["github_pat_"], scan: "run", chars: "word", min: 20, display: true },
  { kind: "format", id: "sk-key", name: "sk- key", prefixes: ["sk-"], scan: "run", chars: "part", min: 20, nonAlnumStart: true, display: true },
  { kind: "format", id: "agentrun-api-key", name: "AgentRun API key", prefixes: ["ar_key_"], scan: "named", display: true },
  { kind: "format", id: "slack-token", name: "Slack token", prefixes: [..."abposre"].map((letter) => `xox${letter}-`).concat("xapp-"), scan: "run", chars: "alnum-dash", min: 10, display: true },
  { kind: "format", id: "jwt", name: "JWT", prefixes: ["eyJ"], scan: "named", display: true },
  { kind: "format", id: "webhook-secret", name: "webhook signing secret", prefixes: ["whsec_"], scan: "named", display: true },
  { kind: "format", id: "url-password", name: "URL with a password", prefixes: ["://"], scan: "named", cut: "label" },
  { kind: "format", id: "bearer-token", name: "bearer token", prefixes: ["bearer"], scan: "named", cut: "label", ci: true },
  { kind: "format", id: "url-credential", name: "URL parameter named like a credential", prefixes: ["?", "&"], scan: "named", cut: "label" },

  // The share scrubber keeps its existing bounded matches and the same cut descriptions.
  { kind: "format", id: "huggingface-token", prefixes: ["hf_"], scan: "share", display: true, patternName: "HF_TOKEN", pattern: /hf_[A-Za-z0-9]{30,64}/g },
  { kind: "format", id: "digitalocean-token", prefixes: ["dop_v1_", "doo_v1_", "dor_v1_"], scan: "share", display: true, patternName: "DIGITALOCEAN_TOKEN", pattern: /do[opr]_v1_[a-f0-9]{64}/g },
  { kind: "format", id: "pypi-token", prefixes: ["pypi-AgEIcHlwaS5vcmc"], scan: "share", display: true, patternName: "PYPI_TOKEN", pattern: /pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{32,4096}/g },
  { kind: "format", id: "sendgrid-key", prefixes: ["SG."], scan: "share", display: true, patternName: "SENDGRID_KEY", pattern: /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g },

  // Existing cut descriptions for values found by another rule.
  { kind: "format", id: "age-key", prefixes: ["AGE-SECRET-KEY-"], scan: "display", display: true },
  { kind: "format", id: "model-api-key", prefixes: ["sk-ant-", "sk-proj-"], scan: "display", display: true },
  { kind: "format", id: "gitlab-token", prefixes: ["glpat-"], scan: "display", display: true },
  { kind: "format", id: "npm-token", prefixes: ["npm_"], scan: "display", display: true },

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
  .filter((row) => row.kind === "format" && row.display)
  .flatMap((row) => row.prefixes)
  .sort((a, b) => b.length - a.length);

export const SHARE_FORMATS = SHAPE_ROWS.filter((row) => row.scan === "share");
