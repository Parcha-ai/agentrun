// A child of sentry-dsn.test.mjs: one fault handed over (captureFault) while the client is still starting, then the
// bounded flush a stop makes (flushFaults), then exit: the issue must be out by then.
import { writeSync } from "node:fs";

const { captureFault, flushFaults } = await import("../../dist/sentry.js");
const captured = captureFault(new Error("a fault just before a stop"), { where: "request", tags: { route: "/v2/runs/run-stop" } });
const flushed = await flushFaults(5_000);
writeSync(1, `REPORT ${JSON.stringify({ captured: Boolean(captured), flushed })}\n`);
process.exit(0);
