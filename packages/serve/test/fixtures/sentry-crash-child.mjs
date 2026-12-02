// A child of sentry-dsn.test.mjs: the runner process's last resort (runner/main.ts lastResort) installed as runnerMain
// installs it, in a process whose environment the test sets, every module it resolves watched. It then throws an error
// nothing handles, whose message is argv[2]; the last resort says it, reports it when SENTRY_DSN is set, and exits 1.
// The child loads dist/sentry.js either way: with no DSN, that loads nothing of Sentry.
// As it exits it prints, as its last line, every @sentry and @opentelemetry module it resolved.
import { writeSync } from "node:fs";
import { registerHooks } from "node:module";

const loaded = [];
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@sentry/") || specifier.startsWith("@opentelemetry/")) loaded.push(specifier);
    return next(specifier, context);
  },
});

// argv[3] "server": the server's last resort (sentry.ts crashExit), as the CLI installs it, in place of the runner's.
const { lastResort } = await import("../../dist/runner/main.js");
const { crashExit } = await import("../../dist/sentry.js");
const fatal = process.argv[3] === "server" ? crashExit((line) => void writeSync(2, line), (code) => process.exit(code)) : lastResort("runner-crash-1");
process.on("unhandledRejection", fatal);
process.on("uncaughtException", fatal);
process.on("exit", (code) => void writeSync(1, `REPORT ${JSON.stringify({ code, loaded: [...new Set(loaded)] })}\n`));
setTimeout(() => {
  throw new Error(process.argv[2]);
}, 10);
