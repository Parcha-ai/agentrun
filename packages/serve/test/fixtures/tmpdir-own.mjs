// Each test process's own temporary folder: TMPDIR (so os.tmpdir(), and every process it starts) is a fresh folder under
// the one the process was given, removed when it exits. The test files run in parallel processes, and a folder named by
// something two files share would otherwise be one folder for both: a workflow run with no data directory makes
// <tmpdir>/agentrun-workflow-<run id> (workspace/paths.ts runTempFolder), and each file's store numbers its runs from 1.
// sqlite-guard-register.mjs imports this first, so every test process the package's scripts start has its own.
// packages/run-adapters-claude-agent's test script loads this directly with --import.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A short name: a socket a test makes under it must fit in a Unix socket's path (about 104 bytes).
const own = mkdtempSync(join(tmpdir(), "art-"));
process.env.TMPDIR = own;
if (process.platform === "win32") process.env.TEMP = process.env.TMP = own;
process.on("exit", () => rmSync(own, { recursive: true, force: true, maxRetries: 2 }));
