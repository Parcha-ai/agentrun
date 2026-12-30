// A person's zone, from a request to the one day it is needed for (person-day.ts).
import { dayIn } from "./environment.js";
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

/** What a message's row keeps of the day at `at` for a person in `zone`: the day, and whether the person's words before it
 *  in run `id` had another. Where none before it says its day, the one the run began on is taken: its agent may go on with
 *  what it was told then. */
export async function dayWithMessage(store: Pick<Store, "runs" | "commands">, id: string, zone: string, at: Date): Promise<{ readonly day: string; readonly changed: boolean }> {
  const day = dayIn(at, zone);
  const before = (await store.commands(id, 0)).map((command) => personDayOf((command.body as { person_day?: unknown } | null)?.person_day)).findLast((one) => one !== undefined)
    ?? readLaunchBody((await store.runs.launch(id)).body)?.personDay ?? dayIn(new Date((await store.runs.get(id))!.startedAt), zone);
  return { day, changed: before !== day };
}

/** Who starts a run, as its request says it: the zone, and when the request arrived. */
export type Starter = { readonly zone: string; readonly at: Date };

/** What a new run's launch keeps of the day for the `person` who starts it: nothing on a run no agent reads its first
 *  message in. */
export function dayAtStart(launch: RunLaunch, kind: string, person: Starter | undefined): Pick<RunLaunch, "personDay"> {
  if (person === undefined || kind !== "agentic" || launch.trigger || launch.native || launch.mediaProgram || launch.pane) return {};
  return { personDay: dayIn(person.at, person.zone) };
}
