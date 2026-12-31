// wake: a run sets a wake on itself (run-wakes.ts), lists its own and takes one back. A host tool on every harness, bound
// beside web_fetch and calendar_events (tool-list.ts `host`), offered only where AGENTRUN_RUN_WAKES is on. The run's process
// holds no trigger: its runner writes the row (runner/wake-rows.ts), for the claim's own run, whatever the process names.
import { defineExtension, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import { runWakes } from "./env-switch.js";
import { forModel } from "./result.js";
import { held } from "./runner/held.js";
import type { ToolBinding, ToolHost } from "./tools.js";
import { isObject } from "./validate.js";
import { WAKE_TOOL, wakeDescription } from "./wake-names.js";

export function wakeRegistration(wholeWorkspace = false): ToolRegistration {
  return defineTool({
    name: WAKE_TOOL,
    description: wakeDescription(wholeWorkspace),
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["set", "list", "remove"] },
        reason: { type: "string", description: "With set: your note to yourself, read back to you when you wake." },
        in_s: { type: "integer", description: "With set: once, this many seconds from now." },
        at: { type: "string", description: "With set: once, at this ISO date-time with an offset." },
        every_s: { type: "integer", description: "With set: every this many seconds, first that long from now." },
        cron: { type: "string", description: "With set: five cron fields, minute hour day-of-month month day-of-week." },
        timezone: { type: "string", description: "With cron: the IANA zone it is read in. Default UTC." },
        pull_request: {
          type: "object", additionalProperties: false, required: ["repository", "number"], description: "With set: when something happens on your pull request.",
          properties: { repository: { type: "string", description: "owner/name" }, number: { type: "integer" } },
        },
        connection: {
          type: "object", additionalProperties: false, required: ["name", "event"], description: "With set: when an event comes at a connection of yours. Needs until.",
          properties: { name: { type: "string", description: "The connection, such as googlecalendar." }, event: { type: "string", description: "What to wait for there, such as calendar_change." }, thread: { type: "string", description: "The id of the one conversation to wait for, begun by you." } },
        },
        until: { type: "string", description: "With every_s, cron, pull_request or connection: the last time it may come, an ISO date-time with an offset." },
        id: { type: "string", description: "With remove: the wake's id." },
      },
    } as unknown as TSchema,
    // A set run again under its call's id finds the wake it made; a list and a removal change nothing the second time.
    replay: "safe",
    execute: async (args, api) => {
      const runner = held();
      if (!runner) return forModel(`${WAKE_TOOL}: a wake is set on the runner, which this run is not on.`, { isError: true });
      return runner.wakeCall(isObject(args) ? args : {}, api?.callId);
    },
  }) as unknown as ToolRegistration;
}

/** wake bound for the run `host` serves; nothing where this server wakes no run. */
export async function bindWake(host: ToolHost): Promise<ToolBinding> {
  if (!runWakes(host.env)) return { tools: [], extensions: [] };
  const registration = wakeRegistration(host.places !== undefined);
  const extension = defineExtension({ name: "wake", tools: [registration] });
  host.install(extension);
  return { tools: [registration], extensions: [extension] };
}
