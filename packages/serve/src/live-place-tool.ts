// person_location: the newest place of a person who shares it while the agent works (live-place.ts). A host tool on every
// harness, given only to a run whose questions may ask for that (its launch's offers) beside ask_person, so it is no tool
// an agent is granted by name and none a subagent, a script or a workflow has. The run's process reads no store: its
// runner answers, for the claim's own run alone.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import { LIVE_TOOL } from "./device-kinds/index.js";
import { WAIT_MOST_S } from "./device-kinds/location.js";
import { offersLive } from "./device-answers.js";
import { forModel } from "./result.js";
import type { RunLaunch } from "./run-launch.js";
import { held } from "./runner/held.js";
import { ASK_TOOL } from "./tools.js";
import { isObject } from "./validate.js";

/** Whether a run granted `granted` is given the tool. */
export const readsLive = (launch: Pick<RunLaunch, "deviceAnswers" | "toldAnswers">, granted: readonly string[]): boolean =>
  granted.includes(ASK_TOOL) && offersLive(launch);

export const liveRegistration = (): ToolRegistration => defineTool({
  name: LIVE_TOOL,
  description: "Where the person is now, while they share it: their newest place and how old it is. A rough one may be about fifteen minutes old, and older while they stay in the same area. It has one only after they answered a question of yours that asked for their location with live, and only while you work, at most an hour; it ends when somebody else writes. To follow them, wait here with moved_m instead of asking again and again: it answers once they have moved, when the time is over, or at once when they stop sharing or a message comes, and says which. When the time is over, wait again: it does not mean that they stand still, so go by how old the place is and within how many metres. Each call is a step of yours that costs: one with moved_m and the longest wait is better than many short ones. Say in words where they are, and give no coordinates unless they ask for them: others may read the run. Call it itself, never from a script.",
  parameters: { type: "object", additionalProperties: false, properties: {
    moved_m: { type: "number", minimum: 0, description: "Wait until they are this many metres from the starting place: where you read them first, or last without moved_m, or where they were at the last move you were told. The first call for a sharing answers at once, for there is no starting place yet: that is no move. A wait that runs out keeps it, so small steps add up. No move is told that is smaller than the metres a place is within: about 1000 for a rough one." },
    wait_s: { type: "number", minimum: 0, maximum: WAIT_MOST_S, description: `The longest to wait, in seconds: ${WAIT_MOST_S} at most, and with moved_m alone. With neither, the answer comes at once.` },
  } } as unknown as TSchema,
  replay: "safe",
  execute: async (args, _api, context) => {
    const runner = held();
    return runner ? forModel(await runner.personLocation(isObject(args) ? args : {}, context?.abortSignal)) : forModel(`${LIVE_TOOL}: a place is read on the runner, which this run is not on.`, { isError: true });
  },
}) as unknown as ToolRegistration;
