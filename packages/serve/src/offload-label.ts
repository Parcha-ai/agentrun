// Show the size or the kept name, never the command.
import { OFFLOAD_TOOL } from "./offload-names.js";
import { registerLabel, type LabelFn } from "./timeline/index.js";
import { isObject } from "./validate.js";

const offloadLabel: LabelFn = (args, result) => {
  if (isObject(args) && "end" in args) {
    const target = typeof args.end === "string" && /^[a-z0-9-]{1,40}$/.test(args.end) ? "the kept computer " + args.end : "a kept computer";
    return (result ? "Asked to end " : "Ending ") + target;
  }
  if (isObject(args) && isObject(args.keep) && typeof args.keep.name === "string" && /^[a-z0-9-]{1,40}$/.test(args.keep.name))
    return (result ? "Ran" : "Running") + " a command on the kept computer " + args.keep.name;
  const size = isObject(args) && typeof args.size === "number" ? ` of ${args.size} processors` : "";
  return result ? `Ran a command on a second computer${size}` : `Running a command on a second computer${size}`;
};
registerLabel(OFFLOAD_TOOL, offloadLabel, { many: (n) => `Ran ${n} commands on a second computer` }, { name: "Second computer", saysFailure: true });
