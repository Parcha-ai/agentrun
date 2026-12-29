// The label stays short. Only the result row carries the wake's reason.
import { registerLabel, registerResultFields, scrubUrls, type LabelFn } from "./timeline/index.js";
import { isObject } from "./validate.js";
import { watchedPull } from "./wake-pull-request.js";
import { WAKE_TOOL } from "./wake-names.js";

const wakeLabel: LabelFn = (args, result) => {
  const action = isObject(args) ? args.action : undefined;
  if (result?.isError) return action === "remove" ? "Couldn't remove a wake" : action === "list" ? "Couldn't read its wakes" : "Couldn't set a wake";
  if (action === "remove") return result ? "Removed a wake" : "Removing a wake";
  if (action === "list") return result ? "Read its wakes" : "Reading its wakes";
  return result ? "Set a wake for later" : "Setting a wake for later";
};

registerLabel(WAKE_TOOL, wakeLabel, { many: (n) => `Saw to its wakes ${n} times` }, { name: "Wake later", saysFailure: true });

registerResultFields(WAKE_TOOL, ({ set, wakes }) => {
  if (typeof set !== "string" || !set || !Array.isArray(wakes)) return;
  const selected = wakes.find((item) => isObject(item) && item.id === set);
  if (!isObject(selected)) return;
  const { reason, next_at: at, pull_request } = selected;
  if (typeof reason !== "string" || (at !== null && (typeof at !== "string" || !Number.isFinite(Date.parse(at))))) return;
  const pull = watchedPull(pull_request);
  if (pull_request !== undefined && !pull) return;
  return { wake: { why: scrubUrls(reason), at, ...(pull ? { pull_request: pull } : {}) } };
});
