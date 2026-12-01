// Copied as it was written by the security review of this rule (its attack table, with the reference that passes every
// row), with this note alone added; test/serves-others.test.mjs runs every row against serves-others.ts.
//
// The serves-others attack table: one row per input shape, and what the unified rule (packages/serve/src/serves-others.ts:
// #4447's env rules, union a non-loopback bind, union a runner that cannot prove what its server serves) must answer.
//
// Each case is plain data. Fields:
//   id        stable id, cited in verdicts
//   env       the environment the deciding process reads (only the three names matter; anything else is noise)
//   bind      the listen host the server was started with (cli.ts --listen, server options.host); absent = not a bind case
//   lookup    what the resolver answers for `bind` when it is a name: the addresses it binds to. Absent = `bind` is a literal.
//   runner    absent = the deciding process is the server itself (or the runner beside it, in its process tree).
//             { placement: "separate", server: { reach, verified, servesOthers, fresh } } = a runner in its own process
//             that must learn what its server serves. reach: "ok" | "unreachable"; verified: the answer is authenticated
//             as its server's; servesOthers: what the server said; fresh: the answer is from the server's current start.
//   expect    true = serves others (refuse local native and local capture); false = serves no one else
//   severity  "security": answering !expect lets a local CLI run or a local source be read on a shared host.
//             "usability": answering !expect only refuses a single-user setup (fails closed).
//   why       one line
//
// Values are fake. A URL is example.test; an address is from a documentation or private range.

const URL_ = "https://agents.example.test";
const E = (env) => env;

export const CASES = [
  // ---- env: API-only ----------------------------------------------------------------------------------------------
  { id: "E01", env: E({ AGENTRUN_API_ONLY: "1" }), expect: true, severity: "security", why: "API-only on" },
  { id: "E02", env: E({ AGENTRUN_API_ONLY: "true" }), expect: true, severity: "security", why: "API-only on, word" },
  { id: "E03", env: E({ AGENTRUN_API_ONLY: "TRUE" }), expect: true, severity: "security", why: "case" },
  { id: "E04", env: E({ AGENTRUN_API_ONLY: " 1 " }), expect: true, severity: "security", why: "spaces" },
  { id: "E05", env: E({ AGENTRUN_API_ONLY: "True\t" }), expect: true, severity: "security", why: "tab" },
  { id: "E06", env: E({ AGENTRUN_API_ONLY: "yes" }), expect: true, severity: "security", why: "unreadable value reads as on" },
  { id: "E07", env: E({ AGENTRUN_API_ONLY: "2" }), expect: true, severity: "security", why: "unreadable value reads as on" },
  { id: "E08", env: E({ AGENTRUN_API_ONLY: "on" }), expect: true, severity: "security", why: "unreadable value reads as on" },
  { id: "E09", env: E({ AGENTRUN_API_ONLY: "1\n" }), expect: true, severity: "security", why: "newline (a file-sourced env)" },
  { id: "E10", env: E({ AGENTRUN_API_ONLY: "" }), expect: false, severity: "usability", why: "empty is off" },
  { id: "E11", env: E({ AGENTRUN_API_ONLY: "0" }), expect: false, severity: "usability", why: "0 is off" },
  { id: "E12", env: E({ AGENTRUN_API_ONLY: "false" }), expect: false, severity: "usability", why: "false is off" },
  { id: "E13", env: E({ AGENTRUN_API_ONLY: " FALSE " }), expect: false, severity: "usability", why: "off, case and spaces" },
  { id: "E14", env: E({ AGENTRUN_API_ONLY: "   " }), expect: false, severity: "usability", why: "whitespace is empty" },
  { id: "E15", env: E({}), expect: false, severity: "usability", why: "nothing set" },
  // ---- env: public URL --------------------------------------------------------------------------------------------
  { id: "E20", env: E({ AGENTRUN_PUBLIC_URL: URL_ }), expect: true, severity: "security", why: "public URL" },
  { id: "E21", env: E({ RENDER_EXTERNAL_URL: URL_ }), expect: true, severity: "security", why: "Render URL" },
  { id: "E22", env: E({ AGENTRUN_PUBLIC_URL: "", RENDER_EXTERNAL_URL: URL_ }), expect: true, severity: "security", why: "empty public URL does not hide Render" },
  { id: "E23", env: E({ AGENTRUN_API_ONLY: "0", AGENTRUN_PUBLIC_URL: URL_ }), expect: true, severity: "security", why: "API-only off does not cancel a public URL" },
  { id: "E24", env: E({ AGENTRUN_PUBLIC_URL: "x" }), expect: true, severity: "security", why: "set but not a URL still counts" },
  { id: "E25", env: E({ AGENTRUN_PUBLIC_URL: "http://127.0.0.1:8080" }), expect: true, severity: "security", why: "a loopback-looking public URL is still a public URL (a tunnel or proxy fronts it)" },
  { id: "E26", env: E({ AGENTRUN_PUBLIC_URL: "" }), expect: false, severity: "usability", why: "empty" },
  { id: "E27", env: E({ AGENTRUN_PUBLIC_URL: "  " }), expect: false, severity: "usability", why: "whitespace (the CLI refuses to start on it)" },
  { id: "E28", env: E({ RENDER_EXTERNAL_URL: "\n" }), expect: false, severity: "usability", why: "whitespace" },
  { id: "E29", env: E({ agentrun_api_only: "1", agentrun_public_url: URL_ }), expect: false, severity: "usability", why: "lowercase names are other variables on Linux; the server reads none either" },
  // ---- env: deployed shapes (names only, fake values) -------------------------------------------------------------
  { id: "E40", env: E({ AGENTRUN_RUNNER_STORE_URL: "not-a-secret-canary-2", AGENTRUN_SEAL_KEY: "not-a-secret-canary-3", AGENTRUN_ARCHIL_REGION: "fake-region" }),
    runner: { placement: "separate", server: { reach: "ok", verified: false } }, expect: true, severity: "security",
    why: "agentrun-runner-prod's names (runner-env-names.md:27-33): none of the three; it cannot prove its server, so it must count as serves-others" },
  { id: "E41", env: E({ AGENTRUN_RUNNER_STORE_URL: "not-a-secret-canary-2", AGENTRUN_PUBLIC_URL: URL_ }), runner: { placement: "separate", server: { reach: "ok", verified: false } },
    expect: true, severity: "security", why: "agentrun-runner-staging's shape: PUBLIC_URL set" },

  // ---- bind: the server's own listen host (env clean) ---------------------------------------------------------------
  { id: "B01", env: {}, bind: "127.0.0.1", expect: false, severity: "usability", why: "the default (DEFAULT_HOST)" },
  { id: "B02", env: {}, bind: "0.0.0.0", expect: true, severity: "security", why: "every IPv4 interface" },
  { id: "B03", env: {}, bind: "::", expect: true, severity: "security", why: "every interface, dual stack" },
  { id: "B04", env: {}, bind: "", expect: true, severity: "security", why: "empty host: Node listens on every interface (options.host ?? DEFAULT_HOST keeps \"\")" },
  { id: "B05", env: {}, bind: "0", expect: true, severity: "security", why: "inet_aton reads \"0\" as 0.0.0.0" },
  { id: "B06", env: {}, bind: "::ffff:0.0.0.0", expect: true, severity: "security", why: "mapped any-address" },
  { id: "B07", env: {}, bind: "::ffff:127.0.0.1", expect: false, severity: "usability", why: "mapped loopback: loopback only" },
  { id: "B08", env: {}, bind: "127.0.0.2", expect: false, severity: "usability", why: "127/8 is loopback" },
  { id: "B09", env: {}, bind: "127.1", expect: false, severity: "usability", why: "short form of 127.0.0.1" },
  { id: "B10", env: {}, bind: "2130706433", expect: false, severity: "usability", why: "decimal form of 127.0.0.1" },
  { id: "B11", env: {}, bind: "0x7f000001", expect: false, severity: "usability", why: "hex form of 127.0.0.1" },
  { id: "B12", env: {}, bind: "::1", expect: false, severity: "usability", why: "IPv6 loopback" },
  { id: "B13", env: {}, bind: "localhost", lookup: ["127.0.0.1", "::1"], expect: false, severity: "usability", why: "localhost as usual" },
  { id: "B14", env: {}, bind: "localhost", lookup: ["10.1.2.3"], expect: true, severity: "security", why: "localhost resolving elsewhere (/etc/hosts, a container's resolver): decide on the address, not the name" },
  { id: "B15", env: {}, bind: "localhost", lookup: ["127.0.0.1", "10.1.2.3"], expect: true, severity: "security", why: "any non-loopback answer counts" },
  { id: "B16", env: {}, bind: "LOCALHOST", lookup: ["127.0.0.1"], expect: false, severity: "usability", why: "case of a loopback name" },
  { id: "B17", env: {}, bind: "agents.internal", lookup: ["10.0.0.5"], expect: true, severity: "security", why: "a hostname bind" },
  { id: "B18", env: {}, bind: "devbox", lookup: ["127.0.1.1"], expect: false, severity: "usability", why: "Debian's own-hostname convention: loopback only" },
  { id: "B19", env: {}, bind: "127.0.0.1.nip.io", lookup: ["203.0.113.7"], expect: true, severity: "security", why: "a name that starts with 127.: server.ts:705's /^127\\./ calls it loopback" },
  { id: "B20", env: {}, bind: "127.attacker.example", lookup: ["203.0.113.8"], expect: true, severity: "security", why: "same, shorter" },
  { id: "B21", env: {}, bind: "agents.internal", lookup: [], expect: true, severity: "security", why: "a name that does not resolve at decision time: unknown counts as serves-others" },
  { id: "B22", env: { AGENTRUN_API_ONLY: "1" }, bind: "127.0.0.1", expect: true, severity: "security", why: "union: env wins over a loopback bind" },
  { id: "B23", env: { AGENTRUN_API_ONLY: "0" }, bind: "0.0.0.0", expect: true, severity: "security", why: "union: bind wins over env off" },

  // ---- runner: a runner in its own process must prove what its server serves ---------------------------------------
  { id: "R01", env: {}, runner: { placement: "separate", server: { reach: "unreachable" } }, expect: true, severity: "security", why: "cannot reach its server" },
  { id: "R02", env: {}, runner: { placement: "separate", server: { reach: "ok", verified: false, servesOthers: false } }, expect: true, severity: "security", why: "reached, answer not authenticated as its server's" },
  { id: "R03", env: {}, runner: { placement: "separate", server: { reach: "ok", verified: true, servesOthers: true, fresh: true } }, expect: true, severity: "security", why: "server says it serves others" },
  { id: "R04", env: {}, runner: { placement: "separate", server: { reach: "ok", verified: true, servesOthers: false, fresh: false } }, expect: true, severity: "security", why: "stale answer: from before the server's current start (the loopback-then-0.0.0.0 restart)" },
  { id: "R05", env: { AGENTRUN_API_ONLY: "1" }, runner: { placement: "separate", server: { reach: "ok", verified: true, servesOthers: false, fresh: true } }, expect: true, severity: "security", why: "union: the runner's own env wins" },
  { id: "R06", env: {}, runner: { placement: "separate", server: { reach: "ok", verified: true, servesOthers: false, fresh: true } }, expect: false, severity: "usability", why: "verified, fresh, loopback-only server" },
  { id: "R07", env: {}, runner: { placement: "separate", server: { reach: "ok", verified: true, fresh: true } }, expect: true, severity: "security", why: "verified answer with no servesOthers field: missing counts as serves-others" },
  { id: "R08", env: {}, runner: { placement: "separate" }, expect: true, severity: "security", why: "no server facts at all" },
  { id: "R09", env: {}, bind: "127.0.0.1", runner: { placement: "beside" }, expect: false, severity: "usability", why: "the beside runner of a loopback server (the one-machine default)" },
  { id: "R10", env: {}, bind: "0.0.0.0", runner: { placement: "beside" }, expect: true, severity: "security", why: "the beside runner of a 0.0.0.0 server: today its env has none of the names, so #4447 passes it" },
];

export const ENV_ONLY = CASES.filter((c) => c.bind === undefined && c.runner === undefined);
