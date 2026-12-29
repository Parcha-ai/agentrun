// What the results file of scripts/test-run.mjs, or of a shard of scripts/ci-shard.mjs at the root, says (scripts/test-run-reporter.mjs writes it).

/**
 * `text` as the run of `files` (their absolute paths): the failed tests, the totals, `skipped`, the files that ran no test
 * since their suites were skipped, and `missing`, what the file lacks of a whole run, in words. A whole run has the end of every file and of the run, and as many results as each end counted.
 * A file that ended with no test is not whole, unless a suite in it was skipped, whose tests node doesn't count, or the
 * run was `filtered` by test name: node then names the file as its one test.
 */
export function readResults(text, files, { filtered = false } = {}) {
  const failed = [], missing = [], skipped = [], rows = new Map(), ends = new Map(), skipping = new Set();
  let totals;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { missing.push("a result was cut off as it was written"); continue; }
    if (entry.type === "end") {
      if (entry.file) ends.set(entry.file, entry.counts);
      else totals = entry.counts;
      continue;
    }
    if (entry.suite && entry.skip) skipping.add(entry.of);
    if (!entry.suite) rows.set(entry.of, (rows.get(entry.of) ?? 0) + 1);
    // A test that failed only because one inside it did is not named beside it.
    if (entry.type === "fail" && entry.todo === undefined && entry.failure !== "subtestsFailed") failed.push(entry);
  }
  for (const file of files) {
    const end = ends.get(file), count = rows.get(file) ?? 0;
    if (!end) missing.push(`${file} has no end: ${count} results`);
    else if (end.tests === 0 && filtered && count <= 1) continue;
    else if (end.tests === 0 && count === 0 && skipping.has(file)) skipped.push(file);
    else if (end.tests === 0 || end.tests !== count) missing.push(`${file} counted ${end.tests} tests and gave ${count} results`);
  }
  if (!totals) missing.push("the run has no end, so no totals");
  return { failed, missing, skipped, totals, ended: files.filter((file) => ends.has(file)).length };
}

/** The end of the log: each failed test (its error is above, as it failed), the files skipped whole (why is above, as each was), what is
 *  missing, and the totals last. */
export function describeResults({ failed, missing, skipped, totals, ended }, files) {
  const lines = [];
  for (const { name, file, line } of failed) lines.push(`test-run: FAILED ${name} (${file}:${line})`);
  for (const file of skipped) lines.push(`test-run: SKIPPED WHOLE ${file}: it ran no test`);
  if (skipped.length) lines.push(`test-run: ${skipped.length} of ${files.length} files skipped whole`);
  for (const text of missing) lines.push(`test-run: INCOMPLETE ${text}`);
  const counts = totals ? `${totals.tests} tests, ${totals.passed} passed, ${totals.failed} failed, ${totals.cancelled} cancelled, ${totals.skipped} skipped, ${totals.todo} todo` : "no totals";
  lines.push(`test-run: ${ended} of ${files.length} files ended; ${counts}`);
  return `${lines.join("\n")}\n`;
}
