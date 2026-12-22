// `node follow.mjs RUN_ID` prints a run as it goes: what an agent's pane shows when it has no terminal of its own, or has finished.
const { AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: token } = process.env, run = process.argv[2];
// An agent's words can hold terminal codes; print none of them.
const plain = (s) => (s ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
const wrap = (s) => s.split("\n").map((l) => { let at = 0; return l.split(" ").map((w, i) => { const long = w.length + (i ? 1 : 0); if (i && at + long > (process.stdout.columns ?? 80)) { at = w.length; return `\n${w}`; } at += long; return (i ? " " : "") + w; }).join(""); }).join("\n");
const seen = new Map();
for (let after = 0; ;) {
  const res = await fetch(`${base}/runs/${run}/timeline?after=${after}&wait_ms=20000`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) { console.error(`AgentRun answered ${res.status}`); break; }
  const page = await res.json();
  for (const row of page.rows) {
    const text = row.kind === "user_message" ? `\x1b[1m${wrap(`> ${plain((row.text ?? "").split("\n").slice(0, 2).join("\n"))}`)}\x1b[0m`
      : row.kind === "text_block" || row.kind === "final_answer" ? wrap(plain(row.text))
      : row.kind === "tool_use" && row.tool_name !== "exec" ? `\x1b[2m${wrap(`  ${plain(row.summary)}`)}\x1b[0m` : "";
    if (text && seen.get(row.seq) !== text) { seen.set(row.seq, text); console.log(`${text}\n`); }
  }
  after = page.next_after ?? after;
  if (page.final && !page.has_more) await new Promise((r) => setTimeout(r, 1000)); // a message can open the run again
}
