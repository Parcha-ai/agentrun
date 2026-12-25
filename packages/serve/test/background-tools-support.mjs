// The background tools as a run binds them (workspace/run-tools.ts bindTools, over the kernel's registry), on the box a
// test stands in for.
import { createRegistry } from "@parcha/agentrun-kernel/kernel";
import { bindTools } from "../dist/workspace/run-tools.js";

const registry = createRegistry({ maxExecS: 600, shell: "computer", executors: Object.fromEntries(["read", "write", "edit", "bash"].map((name) => [name, async () => ({ text: "" })])) });
/** `box.beforeCall(name)`: what happens in the computer as a call reaches it, before any look of the runner's can. */
export const boundTools = (box) => bindTools(
  { hands: box.hands, names: [] },
  { list: () => registry.list(), invoke: (name, args, call) => (box.beforeCall?.(name), registry.invoke(name, args, call)) },
  ["bash_background", "bash_output", "bash_signal", "bash_list"],
);
