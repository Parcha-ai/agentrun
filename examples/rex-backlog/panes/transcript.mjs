// Prints what an agent said and did, for a run that has no terminal of its own any more.
import { setTimeout as sleep } from "node:timers/promises";
import { questionOf } from "../board/agentrun.mjs";
import { agentrun, plain } from "./client.mjs";

/** Prints a run, and goes on as a message opens it again. Returns when it asks the person something. */
export async function printTranscript(run) {
  const printed = new Map(); // a row may grow, and then it is printed again
  process.stdout.on("resize", () => {
    printed.clear();
    console.clear();
  });
  for (;;) {
    for (const row of await agentrun.rows(run)) {
      const said = row.text ?? row.summary;
      if (printed.get(row.id) === said) continue;
      printed.set(row.id, said);
      const text = format(row);
      if (text) console.log(`${text}\n`);
    }
    if (questionOf(await agentrun.run(run))) return;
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
