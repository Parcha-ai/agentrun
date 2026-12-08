// The image build's check (the Dockerfile runs it as node) that a program its user may execute and not read (root:root
// 0711, as node is in the image) really starts non-dumpable: it starts one as a child and, as the same uid, opens its
// environment. The launcher tries the same at each start, with its own sh, before it takes a secret.
// Only EACCES is the answer a non-dumpable process gives. Anything else exits 1 with a line that names what was readable
// (never its content): a host whose kernel, container or fs.suid_dumpable lets the uid read an exec-only program's
// process would otherwise run every secret-holding step in the open.
//
//   node exec-only-probe.mjs [--settle-ms=N] [program [args...]]   (default: this node, kept running for a few seconds)
// --settle-ms waits N ms after the child starts before reading (the tests use it for a child that clears its own
// dumpable flag after exec; the image's 0711 programs are non-dumpable from exec and need none).
// Exit 0: refused (EACCES). Exit 1: anything else. The child carries one canary variable (CANARY_NAME) so a read is
// named by what it showed: "the canary", or only that the file opened.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";

const CANARY_NAME = "EXEC_ONLY_PROBE_CANARY";
const CANARY = "not-a-secret-canary-exec-only-probe";
const argv = process.argv.slice(2);
const settle = /^--settle-ms=(\d+)$/.exec(argv[0] ?? "");
if (settle) argv.shift();
const [program = process.execPath, ...given] = argv;
const args = argv.length > 0 ? given : ["-e", "setTimeout(() => {}, 15_000)"];

const child = spawn(program, args, { stdio: ["pipe", "ignore", "ignore"], env: { PATH: "/usr/local/bin:/usr/bin:/bin", [CANARY_NAME]: CANARY } });
await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
if (settle) await new Promise((resolve) => setTimeout(resolve, Number(settle[1])));
let answer;
try {
  const text = readFileSync(`/proc/${child.pid}/environ`, "latin1");
  answer = text.includes(CANARY) ? `read its environment, the canary ${CANARY_NAME} in it (${text.length} bytes)` : `read its environment (${text.length} bytes), without the canary`;
} catch (error) {
  answer = error.code === "EACCES" ? "EACCES" : `failed with ${error.code ?? error.name}, not EACCES`;
  if (error.code === "EACCES") {
    // The descriptor table too: a refused environment with a readable fd table is a gap of its own.
    try {
      closeSync(openSync(`/proc/${child.pid}/fd/1`, "r"));
      answer = "refused its environment but opened its fd/1";
    } catch (inner) {
      if (inner.code !== "EACCES") answer = `refused its environment, and its fd/1 failed with ${inner.code ?? inner.name}, not EACCES`;
    }
  }
} finally {
  child.kill("SIGKILL");
}
if (answer !== "EACCES") {
  console.error(`exec-only probe: FAIL ${program} as uid ${process.getuid()}: another process of its uid ${answer}`);
  process.exit(1);
}
console.log(`exec-only probe: PASS ${program} as uid ${process.getuid()}: its environment and fd/1 are refused to another process of its uid (EACCES)`);
