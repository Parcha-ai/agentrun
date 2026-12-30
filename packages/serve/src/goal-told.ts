// The goal of a run as a wake the server sets tells it (triggers.ts wakeRun): read from the run's journal as it is woken,
// for the message (run-wakes.ts wakeInput) and for the launch hook's host, which is told whose words each part is.
import type { Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { goalOf, type GoalShown, goalShown, type GoalWords } from "./going-on.js";
import { readLaunchBody } from "./run-launch.js";
import { hostsEntries, journalRecords, requestsOf } from "./runner/journal-reader.js";
import { commandRequest } from "./runner/loop.js";
import { goalAside } from "./runner/wake-rows.js";
import { type Store, StoreLaunchMissing } from "./store/store.js";
import type { HookGoal } from "./trigger-launch-hook.js";
import { isObject } from "./validate.js";
import { settingOf } from "./workspace/computer-for-claim.js";
import { readKept } from "./workspace/computer-kept.js";

/** `computerGone`: the run's computer was its own for that turn alone, so it went as the run slept, and all on it but the run's folder.
 *  Never while it is still kept for the next message (computer-kept.ts). */
export type GoalTold = { readonly shown: GoalShown; readonly mark: HookGoal; readonly computerGone: boolean };

/** Whether run `runId`'s computer goes at each of its ends (workspace/run-end-computers.ts): one a provider made for the run,
 *  not the agent's own (`persistent`), a paired one or a board. */
async function goesAtItsEnd(store: Pick<Store, "runs" | "agents" | "settings" | "sealedKeys">, runId: string, launch: ReturnType<typeof readLaunchBody> | undefined): Promise<boolean> {
  const run = launch && (await store.runs.get(runId));
  if (!run) return false;
  const setting = await settingOf({ revisionId: run.revisionId, ...(launch?.place ? { place: launch.place } : {}) }, store);
  if (setting === undefined || setting.kind === "none" || setting.kind === "embedded" || setting.persistent === true || !PROVIDERS.some(({ id }) => id === setting.provider)) return false;
  if (!setting.keep_minutes) return true;
  const kept = await readKept(store.settings, runId);
  return !kept || kept.ending === true || kept.ended === true || kept.until <= (await store.sealedKeys.clock());
}

export async function goalTold(store: Pick<Store, "readJournal" | "commands" | "triggers" | "runs" | "agents" | "settings" | "sealedKeys">, runId: string, context: Context): Promise<GoalTold | undefined> {
  const row = await store.runs.launch(runId).catch((error: unknown) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  const launch = row && readLaunchBody(row.body);
  const all = await journalRecords(store.readJournal(runId), context);
  // The run's own conversation alone: what a model asks of its subagent stands in one of its own, as a person's words would.
  const records = { ...all, entries: all.entries.filter((entry) => entry.conversationId === ROOT_CONVERSATION_ID) };
  const aside = await goalAside(store, runId, launch?.goal?.byHost === true);
  const goal = goalOf(records.entries, { stopped: aside.stopped, host: hostsEntries(records, aside) });
  if (!goal) return undefined;
  const shown = goalShown(goal);
  const requests = requestsOf(records);
  // By the request its command came under, or, sent by a client on the session, by its own id.
  const ids = new Map((await store.commands(runId, 0)).flatMap(({ id, body }) => {
    const sent = isObject(body) && typeof body.message_id === "string" ? body.message_id : undefined;
    return sent === undefined ? [] : [[commandRequest(id), sent] as const, [sent, sent] as const];
  }));
  const marked = ({ entry, text }: GoalWords) => ({ message_id: ids.get(requests.get(entry ?? -1) ?? "") ?? null, text });
  return { shown, computerGone: await goesAtItsEnd(store, runId, launch), mark: { messages: shown.messages.map(marked), ...(shown.before.length ? { before_stop: shown.before.map(marked) } : {}) } };
}
