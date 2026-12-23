// Prints what an agent says and does, for a run that has no terminal of its own.
import { setTimeout as sleep } from "node:timers/promises";
import { isBusy, questionOf } from "../board/agentrun.mjs";
import { agentrun, plain } from "./client.mjs";

/** Prints a run as it goes, until it asks the person something or its ticket gets another run. */
export async function printTranscript(run, isCurrent) {
  const printed = new Map(); // a row may grow, and then it is printed again
  process.stdout.on("resize", () => {
    printed.clear();
    console.clear();
  });
  for (;;) {
    const now = await agentrun.run(run);
    const rows = await agentrun.rows(run);
    const last = rows.findLast(format);
    for (const row of rows) {
      if (row === last && row.kind === "text_block" && isBusy(now)) continue; // it is still being written
      const said = row.text ?? row.summary;
      if (printed.get(row.id) === said) continue;
      printed.set(row.id, said);
      const text = format(row);
      if (text) console.log(`${text}\n`);
    }
    if (questionOf(now) || !(await isCurrent())) return;
    await sleep(1000);
  }
}

function format(row) {
  if (row.kind === "user_message") {
    const [first] = plain(row.text).split("\n");
    return `\x1b[1m${wrap(`> ${first}`)}\x1b[0m`;
  }
  if (row.kind === "text_block" || row.kind === "final_answer") return wrap(plain(row.text));
  if (row.kind === "tool_use") return `\x1b[2m${wrap(`  ${plain(row.summary)}`)}\x1b[0m`;
  return "";
}

function wrap(text) {
  const width = process.stdout.columns ?? 80;
  const lines = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      if (line && line.length + 1 + word.length > width) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}
