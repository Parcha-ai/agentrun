// A faux model whose run writes big files from one codemode script, as a model's script can: `Fat <count> <MiB>` makes
// one codemode call writing <count> files of <MiB> MiB each with the write tool, then says "Done: <its answer>".
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));

export default function reply(context, faux) {
  const [, count = "0", mib = "0"] = /^Fat (\d+) (\d+)$/.exec(textOf(context.messages.find((m) => m.role === "user"))) ?? [];
  const results = context.messages.filter((m) => m.role === "toolResult");
  if (results.length > 0) return faux.message(`Done: ${textOf(results.at(-1)).slice(0, 300)}`);
  const script = `const s = "b".repeat(${Number(mib)} * 1024 * 1024); let n = 0; for (let i = 0; i < ${Number(count)}; i++) { await tools.write({ path: "fat-" + i + ".txt", content: s }); n++; } return n;`;
  return faux.message(faux.toolCall("codemode", { script }), { stopReason: "toolUse" });
}
