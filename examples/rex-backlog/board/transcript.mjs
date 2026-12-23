// What the views show of a run's timeline.

const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g;

const isSpeech = (row) => ["text_block", "final_answer"].includes(row.kind) && row.text?.trim();
const clean = (text = "") => text.replace(CONTROL, " ").trim();

/** The last thing the agent said, whole. */
export function lastWords(rows) {
  const row = rows.findLast(isSpeech);
  return row && clean(row.text).slice(0, 2000);
}

/** The last thing the person said to it. */
export function lastMessage(rows) {
  return clean(rows.findLast((row) => row.kind === "user_message")?.text);
}

/** What the agent said and ran, and what came back: { kind: "say" | "run" | "out", text }, a line each. */
export function steps(rows) {
  return rows.flatMap((row) => {
    const step = stepOf(row);
    if (!step) return [];
    const text = clean(step.text).split("\n")[0].slice(0, 300);
    return text ? [{ kind: step.kind, text }] : [];
  });
}

function stepOf(row) {
  if (isSpeech(row)) return { kind: "say", text: row.text };
  if (row.tool_name !== "bash") return undefined;
  if (row.kind === "tool_use") {
    const command = row.tool_input_preview || row.summary || "";
    return { kind: "run", text: command.replace(/^cd (\/workspace\/)?shop\s*&&\s*/, "") };
  }
  // Only an answer of one line says something on its own.
  const output = clean(row.tool_result_preview ?? "");
  if (row.kind === "tool_result" && !output.includes("\n")) return { kind: "out", text: output };
  return undefined;
}
