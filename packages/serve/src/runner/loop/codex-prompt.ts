import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import type { AdapterSession } from "@parcha/agentrun-kernel";
import { KINDS, type SessionKeyData } from "../journal-kinds.js";
import { findData, type Gate } from "../loop.js";

/** A command sent as a turn of its own has a flushed send mark before its prompt, then a turn start with
 *  its command's take. Sends are serial. If the runner died in between, the sole prompt after that mark
 *  in the main session is this command's, even when Codex assigned its own id. An open session delivers
 *  pending prompts and checks its mirrored thread for placed ones on recover(). */
export async function codexPromptAtTakeover(root: readonly EntryRecord[], key: string, session: AdapterSession, journal: Gate["journal"], context: Context): Promise<{ command: number; stopped: boolean; again: boolean } | undefined> {
  // Only an open turn can still deliver an answer. Before the first turn, the prompt also carries the
  // original input, so leave both lines to the normal first-input path.
  if (session.state !== "open_turn" || !session.holds || !root.some((entry) => entry.kind === KINDS.turnStart)) return;
  const mark = root.findLast((entry) => entry.kind === KINDS.messageSending || entry.kind === KINDS.turnStart || entry.kind === KINDS.end);
  if (mark?.kind !== KINDS.messageSending) return;
  const command = (mark.data as { commandId?: number }).commandId;
  const log = findData<SessionKeyData>(root, KINDS.sessionKey, (data) => data.key === key);
  if (command === undefined || !log) return;

  let prompt: string | undefined;
  for (let cursor: unknown = undefined; ; ) {
    const page = await journal.scanEntries({ conversationId: log.conversation as ConversationId, order: "descending" }, 50, cursor as never, context);
    for (const entry of page.items) {
      if (Number(entry.id) <= Number(mark.id)) break;
      if (entry.kind !== "kernel.submission") continue;
      const data = entry.data as { kind?: string; id?: string };
      if (data.kind !== "prompt") continue;
      if (prompt !== undefined || typeof data.id !== "string") return;
      prompt = data.id;
    }
    if (page.next === undefined || Number(page.items.at(-1)?.id) <= Number(mark.id)) break;
    cursor = page.next;
  }
  if (!prompt) return;
  // A placed message can still be held after its stop. A stop before the send mark belongs to an earlier turn.
  if (session.stoppedUnread?.(prompt) || session.stoppedUnread?.() || session.stoppedOnRecord ||
      root.slice(root.indexOf(mark) + 1).some((entry) => entry.kind === KINDS.turnEnd && (entry.data as { status?: string }).status === "interrupted")) {
    return { command, stopped: true, again: false };
  }
  if (session.holds(prompt)) {
    const again = await session.resendsOnRecovery?.(prompt) ?? true;
    return { command, stopped: false, again };
  }
}
