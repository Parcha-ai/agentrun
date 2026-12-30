// The node:test reporter of CI's test runs: the spec reporter's text, and beside it each result, and each file's own end, as
// one line of JSON in the file `?results=` of its URL names. scripts/test-run-results.mjs reads them.
// CI keeps these files for anyone to read, unmasked: they say a test's name, its result and its time. An error's text, a
// skip's reason and what a test prints stay in the log.
// Each failed test's error goes to stderr as the test fails, too. The spec reporter prints the errors at the run's end
// alone, which a run stopped at its job's limit may never reach: a file that hung after a failed test hid why. It is the
// spec reporter's text, in the same lines, so it shows nothing that one would not.
import { openSync, writeSync } from "node:fs";
import { spec } from "node:test/reporters";
import { inspect } from "node:util";

const said = (value) => (value === undefined || value === false ? undefined : true);

/** An event's line, if it has one. */
function lineOf({ type, data }) {
  if (type === "test:summary") return `${JSON.stringify({ type: "end", file: data.file, counts: data.counts })}\n`;
  if (type !== "test:pass" && type !== "test:fail") return undefined;
  const error = data.details?.error;
  // A test that failed only because one inside it did has no error of its own; a todo's failure is none.
  if (type === "test:fail" && data.todo === undefined && error?.failureType !== "subtestsFailed") {
    process.stderr.write(`test-run: ERROR ${data.name} (${data.file}:${data.line})\n${inspect(error?.cause ?? error, { breakLength: Infinity }).replace(/^/gm, "    ")}\n`);
  }
  // Node counts none of its tests, so the file may end with none: why it was skipped, beside the file's name.
  if (data.skip !== undefined && data.details?.type === "suite") {
    process.stderr.write(`test-run: SKIPPED SUITE ${data.name} (${data.file}:${data.line}): ${typeof data.skip === "string" && data.skip ? data.skip : "no reason given"}\n`);
  }
  return `${JSON.stringify({
    type: type === "test:pass" ? "pass" : "fail", name: data.name, file: data.file, line: data.line,
    // The test file it ran in: `file` is a helper's when the helper calls test().
    of: data.entryFile ?? data.file,
    // 0 for a test or a suite no other one holds: those of a file run one after the other, so their times are the file's.
    nesting: data.nesting,
    suite: data.details?.type === "suite" || undefined, skip: said(data.skip), todo: said(data.todo), ms: data.details?.duration_ms,
    failure: error?.failureType,
  })}\n`;
}

// It is the spec reporter, which writes each result down on the way. A reporter of its own beside that one held it back: a
// run that is stopped (SIGTERM) hands out all it still holds and exits at once, and the log and the results lost that end.
const results = openSync(new URL(import.meta.url).searchParams.get("results"), "a");
const reporter = new spec(), print = reporter._transform;
reporter._transform = function (event, encoding, done) {
  const line = lineOf(event);
  if (line) writeSync(results, line);
  print.call(this, event, encoding, done);
};
export default reporter;
