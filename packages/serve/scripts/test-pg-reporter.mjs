// A node:test reporter: each result, and each file's own end, as one line of JSON. scripts/test-pg-results.mjs reads them.
import { inspect } from "node:util";

export default async function* results(source) {
  for await (const { type, data } of source) {
    if (type === "test:summary") yield `${JSON.stringify({ type: "end", file: data.file, counts: data.counts })}\n`;
    if (type !== "test:pass" && type !== "test:fail") continue;
    const error = data.details?.error;
    yield `${JSON.stringify({
      type: type === "test:pass" ? "pass" : "fail", name: data.name, file: data.file, line: data.line,
      suite: data.details?.type === "suite" || undefined, skip: data.skip, todo: data.todo, ms: data.details?.duration_ms,
      failure: error?.failureType, error: error ? inspect(error.cause ?? error) : undefined,
    })}\n`;
  }
}
