// The main agent's pane: its run, opened in Claude Code.
import { createInterface } from "node:readline/promises";
import { askBoard, attach } from "./client.mjs";

/** Opens the terminal. Returns false when that failed, with the reason on the screen. */
async function open() {
  try {
    const { said: run } = await askBoard("/lead", {});
    return (await attach("claude", run)) === 0;
  } catch (error) {
    console.error(error.message);
    return false;
  }
}

while (!(await open())) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  await input.question("\n  Press enter to try again. ");
  input.close();
}
