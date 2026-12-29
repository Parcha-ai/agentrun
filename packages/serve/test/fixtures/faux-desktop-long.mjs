// A faux model that looks at its desktop (computer_screenshot), then waits for the test. A run whose first message says
// "[take-notes]" makes a second call beside that look, one with a long argument: its rows hold a text too long to check on the
// server's thread. The test counts the looks through globalThis[Symbol.for("agentrun.test.first")] (a function) and lets
// the runs go by resolving the promise at globalThis[Symbol.for("agentrun.test.held")].
export default async function reply(context, faux) {
  const messages = JSON.stringify(context.messages);
  if (!context.messages.some((m) => m.role === "toolResult")) {
    const note = messages.includes("[take-notes]") ? [faux.toolCall("take_note", { text: "the widget order shipped on time. ".repeat(6000) })] : [];
    return faux.message([...note, faux.toolCall("computer_screenshot", {})], { stopReason: "toolUse" });
  }
  globalThis[Symbol.for("agentrun.test.first")]?.();
  await new Promise((resolve) => {
    globalThis[Symbol.for("agentrun.test.held")]?.then(resolve);
    faux.signal?.addEventListener("abort", resolve, { once: true });
  });
  return faux.message("Done.");
}
