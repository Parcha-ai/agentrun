// wake on the timeline (timeline/labels.ts registerLabel): what the run did about its wakes, never its reason.
import { registerLabel, type LabelFn } from "./timeline/index.js";
import { isObject } from "./validate.js";
import { WAKE_TOOL } from "./wake-names.js";

const wakeLabel: LabelFn = (args, result) => {
  const action = isObject(args) ? args.action : undefined;
  if (result?.isError) return action === "remove" ? "Couldn't remove a wake" : action === "list" ? "Couldn't read its wakes" : "Couldn't set a wake";
  if (action === "remove") return result ? "Removed a wake" : "Removing a wake";
  if (action === "list") return result ? "Read its wakes" : "Reading its wakes";
  return result ? "Set a wake for later" : "Setting a wake for later";
};

registerLabel(WAKE_TOOL, wakeLabel, { many: (n) => `Saw to its wakes ${n} times` }, { name: "Wake later", saysFailure: true });
