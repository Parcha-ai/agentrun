// team on the timeline (timeline/labels.ts registerLabel): what the run did about its team, never a worker's words.
import { registerLabel, type LabelFn } from "./timeline/index.js";
import { TEAM_TOOL } from "./team.js";
import { isObject } from "./validate.js";

const DONE: Readonly<Record<string, readonly [string, string, string]>> = {
  start: ["Starting a worker", "Started a worker", "Couldn't start a worker"],
  list: ["Looking at the team", "Looked at the team", "Couldn't look at the team"],
  read: ["Reading a worker", "Read a worker", "Couldn't read a worker"],
  message: ["Sending a message", "Sent a message", "Couldn't send a message"],
  stop: ["Stopping a worker", "Stopped a worker", "Couldn't stop a worker"],
};

const teamLabel: LabelFn = (args, result) => {
  const action = isObject(args) && typeof args.action === "string" && Object.hasOwn(DONE, args.action) ? args.action : "list";
  const [doing, did, not] = DONE[action]!;
  return result?.isError ? not : result ? did : doing;
};

registerLabel(TEAM_TOOL, teamLabel, { many: (n) => `Saw to its team ${n} times` }, { name: "Team", saysFailure: true });
