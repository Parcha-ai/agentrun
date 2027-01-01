// The test files `npm run test:pg` runs (scripts/test-pg.mjs), and their shares when the suite runs in several jobs.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const HELPERS = ["store-helpers.mjs", "store-support.mjs", "runner-support.mjs", "store-target.mjs"];
const SIBLING = /\b(?:from\s+|import\s*\(\s*)(["'])\.\/([^/"'\s]+\.mjs)\1/g;

/** Files that take something else from those helpers and open no store on Postgres: the job leaves them out. One that comes
 *  to open it leaves this list. A file that opens none and isn't here fails the job (test/store-target.mjs). */
export const NONE_OPENED = new Set([
  "access-settings-contract", "adapter-loop-phase", "adapter-pi-attached-stop", "adapter-pi-cap-cache-miss",
  "adapter-pi-end-of-run", "adapter-pi-hand-back", "agent-delete", "approval-note-cut", "archil-throttled-read",
  "background-end-final-sync", "cap-note-counted", "cap-unknown", "cap-words-harness", "cap-wrap-up",
  "checks-apart-run", "claude-run-attach", "client-hang-up", "codex-run-attach", "codex-run-wakes",
  "codex-seed-same-user", "composio-config-seal", "computer-held", "computer-janitor", "computer-live-http",
  "computer-takeover-store", "final-sync-early-answer", "graph-redact",
  "held-computer-routes-contract", "held-live-usage", "host-model-login", "host-scope", "journal-big-writes",
  "learn-follow-up-cli", "learn-replay-api", "learn-reset-learning", "listener-takeover-contract", "mcp-allow-reads",
  "mcp-listing-fan-out", "mcp-meta", "mcp-pin-at-save", "mcp-shared-schema-harness", "native-end-controls",
  "operator-github", "otel-agent-name", "otel-endpoint-refused", "otel-request-spans", "output-limit-answer",
  "owned-computers", "pane-loop-layers", "parse-apart", "person-day", "pi-summary-copy-note", "planted-run-reads",
  "question-record", "remote-script", "replaced-process-cap", "run-allowances-used", "run-child-end-ledger-stop",
  "run-egress", "run-end-cost", "run-end-repair", "run-end-teardown", "run-files-during-purge", "run-process-stop-signals",
  "run-purge", "run-purge-bytes", "run-purge-usage", "run-recordings-read", "run-tools-cost",
  "runner-browser-computer", "runner-call-nodes", "runner-claim-affinity", "runner-close-hung-computer",
  "runner-failed-resume-computers", "runner-floor-hint", "runner-github-app-cli", "runner-keyed-learning",
  "runner-learning-claim-lost", "runner-learning-end-custody", "runner-live-redact", "runner-loop-flush",
  "runner-loop-listeners", "runner-mcp-cli", "runner-mcp-real-gate",
  "runner-mode2-left-mount", "runner-passes-run-on", "runner-process",
  "runner-promote-replay", "runner-revoke-every-outcome", "runner-steer-before-ask", "runner-stop-supersede-paid",
  "runner-support-within", "runner-wf-pause", "script-jail", "sdk-inbox-terminal", "sdk-usage", "sentry-dsn", "server-close-background",
  "server-reads-contract", "sign-ins-reads", "spend-cap", "sqlite-guard", "stats", "stop-ends-while-copying",
  "stop-signal-run", "stop-store-closed", "stopped-answer-told", "stopped-command-ends", "stopped-copy-run",
  "store-busy", "store-connection", "store-earlier-version", "store-flush", "store-gpu-deadlines",
  "store-holder-named", "store-learning-upgrade", "store-open-place", "store-pool-size", "store-release-api",
  "store-release-upgrade", "store-roles", "store-schema-warning", "store-target-raw", "store-upgrade-snapshot",
  "store-worker", "template-catalog-contract",
  "timeline-interrupted-answer", "trigger-message-rules", "trigger-webhooks", "triggers", "turn-guard-limits",
  "webhooks-computers", "webhooks-outbox", "webhooks-signing", "workflow-cap", "workflow-money",
  "workflow-read-restart",
  // Through sibling helpers.
  "api-keys", "api-only", "caller", "cancel-stopped-turn", "cluster-internal-ranges", "held-waits",
  "host-chatgpt-login", "host-opencode-login", "known-lines-past-cut", "learn-answer-step-down", "learn-audit-api",
  "learn-audit-ledger", "learn-check-at-compile", "learn-check-reads", "learn-cli-reflecting",
  "learn-compile-raised-cap", "learn-corrections-cap", "learn-corrections", "learn-cost", "learn-diff-store",
  "learn-direct-commit", "learn-follow-up", "learn-front-matter", "learn-grade-archil", "learn-grade-route",
  "learn-grader-compare", "learn-harness-carry", "learn-impact", "learn-inline-follow-up", "learn-inline-race",
  "learn-ledger", "learn-loop", "learn-message-runner-build", "learn-message-said", "learn-node-cost",
  "learn-own-caller", "learn-pending-count", "learn-pending", "learn-promote-once", "learn-reads-contract",
  "learn-reflect", "learn-refuse-store", "learn-refused-serving-hold", "learn-replay-settle",
  "learn-restore-keeps-hold", "learn-restore", "learn-routes", "learn-run-learning-agent", "learn-run-learning",
  "learn-run-receipt", "learn-saved-keys", "learn-seed", "learn-serving-workflow", "learn-unread-retired",
  "learn-use", "learn-view-status", "learn-words", "learn-workflow-revisions", "learn-workflow-run",
  "learn-workflow-tiers", "learn-workspace-reads", "learned-first-mcp", "learned-mcp-nodes", "learned-route-real",
  "learned-route", "learned-stop-cut-booked", "learned-workflow-cap-park", "learning-cuts",
  "learning-end-commit-direct", "learning-fresh-thread", "learning-get-contract", "learning-pointer-history",
  "learning-replay-contract", "learning-served", "learning-writes-contract", "live-cli-run", "live-denied-call",
  "live-group-commit", "live-held", "live-pi-run", "login-egress", "native-search-runner", "openapi",
  "remote-connector", "run-grade-contract", "run-learning-sign-in-cut", "run-model-key-custody",
  "runner-cli-booking", "runner-cli-tier-models", "runner-feedback-rounds", "runner-gateway-model-id",
  "runner-learned-decision-keys", "runner-learned-decisions", "runner-learned-workflow-gate",
  "runner-learned-workflows-seed", "runner-learning-end", "runner-learning-refuse-all", "runner-live-batch",
  "runner-look-back-keeps-end", "runner-pi-booking", "runner-pi-native-search", "runner-replay-tools",
  "runner-run-learning", "runner-tier-saved-keys", "runner-workflow-first", "sdk-compile-base-recovery",
  "sdk-compile-cost-resume", "sdk-native-shadow", "sdk-shadow-check", "sdk-workflow-path",
  "sdk-workflow-withheld-name", "sdk-workflows", "server-reads-without-state-acp-no-load",
  "server-reads-without-state-acp", "server-reads-without-state-claude-agent", "server-reads-without-state-codex",
  "server-reads-without-state-opencode", "server-reads-without-state-pi", "share-host", "skills-on-demand",
  "source-project-learning", "spend-cap-clamp", "stop-pending", "wake-denied", "webhook-env",
  "webhook-names-agent", "webhook-refusal-lock", "webhook-rotate-secret", "webhook-support",
].map((name) => `${name}.test.mjs`));

/** Every test file under `root`'s test/ that opens the store on Postgres through the tests' helpers, as `test/<name>`,
 *  sorted by name. */
export function pgTestFiles(root) {
  const dir = join(root, "test");
  const files = readdirSync(dir).filter((name) => name.endsWith(".mjs"));
  const importers = new Map();
  for (const name of files) {
    for (const [, , sibling] of readFileSync(join(dir, name), "utf8").matchAll(SIBLING)) {
      if (!importers.has(sibling)) importers.set(sibling, []);
      importers.get(sibling).push(name);
    }
  }

  // A Set visits newly added importers too, once each even when helpers import one another.
  const reachesStore = new Set(HELPERS);
  for (const name of reachesStore) {
    for (const importer of importers.get(name) ?? []) reachesStore.add(importer);
  }
  return files
    .filter((name) => name.endsWith(".test.mjs") && reachesStore.has(name) && !NONE_OPENED.has(name))
    .sort()
    .map((name) => join("test", name));
}

/** `--shard=<k>/<n>` as `{ k, n }`, the k-th of n shares; throws on any other text. */
export function parseShard(text) {
  const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(text);
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`${text} is not --shard=<k>/<n>, the k-th of n shares (1/4 to 4/4, say)`);
  return { k: Number(match[1]), n: Number(match[2]) };
}

const named = (seconds) => Object.fromEntries(Object.entries(seconds).map(([name, s]) => [`test/${name}.test.mjs`, s]));

/** A stopgap: each of these has many stores open at once (most of them over 30 connections, by the line "most connections at once"),
 *  and a share's four files at a time then take the database over its limit of 100. scripts/test-pg.mjs runs them one at a time.
 *  Their seconds on Postgres, each measured by itself in the merge queue. */
export const ALONE = named({ "answer-at-question": 66, "message-at-stop": 110, "message-at-approval": 191, "question-beside-a-tool": 205, "run-child-pinned-key": 8 });

/** The other slow files, those of 60 s and more: the seconds their tests took together on Postgres in the merge queue, four
 *  files at a time (the tests' own times in the job's log, by name). */
const SLOW = named({
  "message-at-cancel": 485, "stop-past-message": 464, "own-key-wakes": 416, "run-team": 319, "usage-pause-wake": 292,
  "fal-meter": 265, "model-key-spent": 201, "run-end-inflight": 183, "view-build-outside-snapshot": 176,
  "run-team-who": 169, "run-wake-hosted": 165, "workspace-computer-reconnect": 161, "phone-calls-pg": 159,
  "pi-run-attach": 146, "runner-hand-back-pg": 144, "run-wake-restart": 121, "sign-ins": 113, "server-postgres": 108,
  "decisions-operator-child": 104, "background-end-tells-agent": 101, "runner-close-releases": 100,
  "taken-over-cli-run": 100, "run-wake-connection-gather": 97, "message-lower-cap": 96, "store-postgres": 86,
  "stop-right-after-a-message": 797, "stop-on-record": 279, "server-shared-pg": 76, "run-news": 74, "pi-message-row-late": 73,
  "stop-before-recovery": 73, "runner-ask-browser-wait": 65, "media-chain": 63, "run-stop-wake-store": 63,
  "direct-tools": 62, "runner-computer-note-kept": 62, "chatgpt-plan": 61, "trigger-servers": 61,
  "harness-recipe-runs": 60,
});

/** Every file the seconds are listed for, by `test/<name>`. */
export const TIMED = { ...ALONE, ...SLOW };

/** What a file with no listed time counts as, in seconds: about the mean of the others in the same run. */
const OTHER_SECONDS = 7;

/** How many seconds of tests a share gets through in one second, its files run four at a time (measured in the merge queue). */
const AT_ONCE = 3.5;

/** The time `file` is expected to add to its share: all of it for a file that runs alone, a part of it for one of the four at a time. */
export const expectedSeconds = (file) => (file in ALONE ? ALONE[file] : (SLOW[file] ?? OTHER_SECONDS) / AT_ONCE);

/**
 * The files of the k-th of n shares, in the order given. The files are dealt largest expected time first (then by name),
 * each to the share with the least so far (then the first). Multi-process Postgres tests must end in -pg.test.mjs: they are
 * dealt before the others and each gets its own share while there are enough shares. The CI plan test checks that the
 * matrix has enough shares.
 */
export function shareOf(files, { k, n }) {
  const shares = Array.from({ length: n }, () => ({ files: new Set(), heavy: 0, seconds: 0 }));
  const heavy = (file) => Number(file.endsWith("-pg.test.mjs"));
  const order = [...files].sort((a, b) => heavy(b) - heavy(a) || expectedSeconds(b) - expectedSeconds(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of order) {
    const [least] = [...shares].sort((a, b) => (heavy(file) && a.heavy - b.heavy) || a.seconds - b.seconds);
    least.files.add(file);
    least.heavy += heavy(file);
    least.seconds += expectedSeconds(file);
  }
  return files.filter((file) => shares[k - 1].files.has(file));
}
