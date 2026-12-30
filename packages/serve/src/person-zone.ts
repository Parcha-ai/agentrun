// A person's zone, from a request to the one day it is needed for (person-day.ts).
import { dayIn, runZone, serverZone } from "./environment.js";
import { readLaunchBody, type RunLaunch } from "./run-launch.js";
import type { Store } from "./store/index.js";
import { personDayOf } from "./person-day.js";
import { validZone } from "./trigger-adapter.js";
import { isObject, type Json } from "./validate.js";

/** The field of a start and a message that names the person's zone. */
const ZONE_FIELD = "time_zone";

/** A request's body without the zone it names, and that zone when this server knows it. Any other value is left out and
 *  never told. Taken off before an Idempotency-Key's body is compared: a repeat sent from another zone is the same one. */
export function takeZone(sent: Json): { readonly body: Json; readonly zone?: string } {
  if (!isObject(sent) || !Object.hasOwn(sent, ZONE_FIELD)) return { body: sent };
  const { [ZONE_FIELD]: zone, ...body } = sent;
  return typeof zone === "string" && zone !== "" && validZone(zone) ? { body, zone } : { body };
}

/** The day at `at` for a person in `zone`, where the run's own is another. */
const otherDay = (at: Date, zone: string, runs: string): string | undefined => {
  const day = dayIn(at, zone);
  return day === dayIn(at, runs) ? undefined : day;
};

/** The day at `at` for a person in `zone`, when run `id`'s agent has to be told it with their message: when the run's own
 *  is another, and always once one was told in this run, or the earlier one would be the last the agent knows. */
export async function dayWithMessage(store: Pick<Store, "runs" | "commands" | "triggers">, id: string, zone: string, at: Date): Promise<string | undefined> {
  const launch = readLaunchBody((await store.runs.launch(id)).body);
  const other = otherDay(at, zone, await runZone(store, launch?.inputOrigin));
  if (other !== undefined) return other;
  const told = launch?.personDay !== undefined || (await store.commands(id, 0)).some((command) => personDayOf((command.body as { person_day?: unknown } | null)?.person_day) !== undefined);
  return told ? dayIn(at, zone) : undefined;
}

/** Who starts a run, as its request says it: the zone, and when the request arrived. */
export type Starter = { readonly zone: string; readonly at: Date };

/** What a new run's launch says of the day for the `person` who starts it: nothing where it is the run's own (no message
 *  came before), and nothing on a run no agent reads its first message in. */
export function dayAtStart(launch: RunLaunch, kind: string, person: Starter | undefined): Pick<RunLaunch, "personDay"> {
  if (person === undefined || kind !== "agentic" || launch.trigger || launch.native || launch.mediaProgram || launch.pane) return {};
  const day = otherDay(person.at, person.zone, serverZone());
  return day === undefined ? {} : { personDay: day };
}
