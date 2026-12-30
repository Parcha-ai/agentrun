// offload on the timeline (timeline/labels.ts registerLabel): the size alone, never the command.
import { OFFLOAD_TOOL } from "./offload-names.js";
import { registerLabel, type LabelFn } from "./timeline/index.js";
import { isObject } from "./validate.js";

const offloadLabel: LabelFn = (args, result) => {
  const size = isObject(args) && typeof args.size === "number" ? ` of ${args.size} processors` : "";
  return result ? `Ran a command on a second computer${size}` : `Running a command on a second computer${size}`;
};
registerLabel(OFFLOAD_TOOL, offloadLabel, { many: (n) => `Ran ${n} commands on a second computer` }, { name: "Second computer", saysFailure: true });
