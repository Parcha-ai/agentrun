// The conversation of a run whose record the loop keeps (runner/loop/cli-record.ts, KINDS entries on the root), read as
// pi's messages, so the hub that serves a pi session's clients (pi-attach.ts) serves such a run's too: Grok Build's
// terminal and Muse Code's are clients of one. A person's message and the model's are pi's user and assistant messages, a call's start is
// an assistant message that makes the call, and its end is the call's result. The rest of the record (phases, asks, the
// end-of-run turn, the session's keys) is the host's own, and no client is sent it.
import type { EntryRecord } from "@earendil-works/pi-durable";
import { originOf } from "../../timeline/index.js";
import { type CallEndData, type CallStartData, KINDS, type MessageData, type TurnRecordData } from "../journal-kinds.js";

type Frame = Record<string, unknown>;

const text = (value: string): Frame => ({ type: "text", text: value });

/** For pi and loop records, expose only the origin kind from the host's input entry. A user message cannot supply it. */
export function withInputOrigin(entry: EntryRecord, { origin: _ignored, ...message }: Frame): Frame {
  const origin = entry.kind === KINDS.input ? originOf((entry.data as { origin?: unknown } | undefined)?.origin)?.kind : undefined;
  return origin ? { ...message, origin } : message;
}

/** The messages of a record's entry, none for an entry no client is shown. A result names no tool: only its call does. */
export function recordMessagesOf(entry: EntryRecord): Frame[] {
  switch (entry.kind) {
    case KINDS.message: {
      const { role, text: said } = entry.data as unknown as MessageData;
      return [role === "model" ? { role: "assistant", content: [text(said)] } : { role: "user", content: said }];
    }
    case KINDS.input:
      return ((entry.model ?? []) as readonly unknown[])
        .filter((one): one is Frame => (one as Frame | undefined)?.role === "user")
        .map(({ content }) => withInputOrigin(entry, { role: "user", content }));
    case KINDS.callStart: {
      const { callId, tool, input } = entry.data as unknown as CallStartData;
      return [{ role: "assistant", content: [{ type: "toolCall", id: callId, name: tool, arguments: input ?? {} }] }];
    }
    case KINDS.callEnd: {
      const { callId, status, output } = entry.data as unknown as CallEndData;
      const said = output === undefined ? (status === "done" ? "" : `The call ended ${status}.`) : typeof output === "string" ? output : JSON.stringify(output);
      return [{ role: "toolResult", toolCallId: callId, content: [text(said)], isError: status !== "done" }];
    }
    case KINDS.turnEnd: {
      const { status, error } = entry.data as unknown as TurnRecordData;
      return status === "failed" && error ? [{ role: "assistant", content: [], stopReason: "error", errorMessage: error }] : [];
    }
    default:
      return [];
  }
}

/** What an entry says of the run's turn: it opened, or it is over (`aborted`: a person's stop cut it). */
export function recordTurnOf(entry: EntryRecord): "open" | { readonly aborted: boolean } | undefined {
  if (entry.kind === KINDS.turnStart) return "open";
  return entry.kind === KINDS.turnEnd ? { aborted: (entry.data as unknown as TurnRecordData).status === "interrupted" } : undefined;
}

/** The call an entry says runs from here: one whose start was written as it was sent, or, written while it waited on an
 *  approval (CallStartData.parked), its later mark that it is sent. */
export function recordCallRunsOf(entry: EntryRecord): string | undefined {
  if (entry.kind === KINDS.callSent) return (entry.data as unknown as { callId: string }).callId;
  if (entry.kind !== KINDS.callStart) return undefined;
  const { callId, parked } = entry.data as unknown as CallStartData;
  return parked ? undefined : callId;
}
