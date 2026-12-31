// person_location: the newest place of a person who shares it while the agent works (live-place.ts). A host tool on every
// harness, given only to a run whose questions may ask for that (its launch's offers) beside ask_person, so it is no tool
// an agent is granted by name and none a subagent, a script or a workflow has. The run's process reads no store: its
// runner answers, for the claim's own run alone.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import { LIVE_TOOL } from "./device-kinds/index.js";
import { offersLive } from "./device-answers.js";
import { forModel } from "./result.js";
import type { RunLaunch } from "./run-launch.js";
import { held } from "./runner/held.js";
import { ASK_TOOL } from "./tools.js";

/** Whether a run granted `granted` is given the tool. */
export const readsLive = (launch: Pick<RunLaunch, "deviceAnswers" | "toldAnswers">, granted: readonly string[]): boolean =>
  granted.includes(ASK_TOOL) && offersLive(launch);

export const liveRegistration = (): ToolRegistration => defineTool({
  name: LIVE_TOOL,
  description: "Where the person is now, while they share it: their newest place and how old it is. A rough one may be up to about ten minutes old. It has one only after they answered a question of yours that asked for their location with live, and only while you work, at most an hour; it ends when somebody else writes. Read it again whenever your answer depends on where they have got to. Call it itself, never from a script.",
  parameters: { type: "object", additionalProperties: false, properties: {} } as unknown as TSchema,
  replay: "safe",
  execute: async () => {
    const runner = held();
    return runner ? forModel(await runner.personLocation()) : forModel(`${LIVE_TOOL}: a place is read on the runner, which this run is not on.`, { isError: true });
  },
}) as unknown as ToolRegistration;
