// A node:test reporter: each result, and each file's own end, as one line of JSON. scripts/test-run-results.mjs reads them.
// CI keeps these files for anyone to read, unmasked: they say a test's name, its result and its time. An error's text, a
// skip's reason and what a test prints stay in the log.
const said = (value) => (value === undefined || value === false ? undefined : true);

export default async function* results(source) {
  for await (const { type, data } of source) {
    if (type === "test:summary") yield `${JSON.stringify({ type: "end", file: data.file, counts: data.counts })}\n`;
    if (type !== "test:pass" && type !== "test:fail") continue;
    yield `${JSON.stringify({
      type: type === "test:pass" ? "pass" : "fail", name: data.name, file: data.file, line: data.line,
      // The test file it ran in: `file` is a helper's when the helper calls test().
      of: data.entryFile ?? data.file,
      suite: data.details?.type === "suite" || undefined, skip: said(data.skip), todo: said(data.todo), ms: data.details?.duration_ms,
      failure: data.details?.error?.failureType,
    })}\n`;
  }
}
