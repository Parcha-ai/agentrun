// A session the importer read (@parcha/agentrun-import's turns), as the transcript entries pi writes: what an imported
// run's journal holds (import.ts transcriptOf), and what a pane's timeline shows of the transcript its CLI wrote
// (store-reads/pane-transcript.ts).
import { AssistantEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import type { Session, Turn } from "@parcha/agentrun-import";
import type { EntryLike } from "./timeline/index.js";
import { IMPORTED_API } from "./message-api.js";

/** A turn's transcript entry, with the source's ids of the records it was read from (`record_uuids`) and of a request's
 *  later parts (`record_keys`, Turn.keys): a later import counts a copy of them once. */
export const message = (turn: Turn, model: string | undefined): { entry: typeof UserEntry; model: unknown; data?: unknown } => {
  const written = entryOf(turn, model);
  const ids = { ...(turn.uuids?.length ? { record_uuids: turn.uuids } : {}), ...(turn.role === "assistant" && turn.keys?.length ? { record_keys: turn.keys } : {}) };
  return Object.keys(ids).length ? { ...written, data: { ...(written.data as object | undefined), ...ids } } : written;
};

const entryOf = (turn: Turn, model: string | undefined): { entry: typeof UserEntry; model: unknown; data?: unknown } => {
  if (turn.role === "user")
    return {
      entry: UserEntry,
      model: {
        role: "user",
        content: [{ type: "text", text: turn.text }],
        timestamp: turn.at,
      },
    };
  // The harness's own line, as an interrupt is written: a user's entry, by its author, so no request.
  if (turn.role === "note")
    return {
      entry: UserEntry,
      model: { role: "user", content: [{ type: "text", text: turn.text }], timestamp: turn.at },
      data: { author: turn.author },
    };
  if (turn.role === "toolResult")
    return {
      entry: ToolResultEntry as unknown as typeof UserEntry,
      model: {
        role: "toolResult",
        toolCallId: turn.callId,
        toolName: turn.name,
        content: [{ type: "text", text: turn.text }],
        isError: turn.isError,
        timestamp: turn.at,
      },
      data: { diagnostics: [] },
    };
  const [provider, ...id] = (turn.model ?? model ?? "imported/unknown").split("/");
  const cost = turn.costUsd;
  // A request the source gave no counts for keeps zeros, which a run's metrics read as unmetered, never as 0 tokens.
  const { input, output, cacheRead, cacheWrite, cacheWrite1h } = turn.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    entry: AssistantEntry as unknown as typeof UserEntry,
    model: {
      role: "assistant",
      content: turn.error !== undefined ? [] : [...(turn.text ? [{ type: "text", text: turn.text }] : []), ...turn.calls],
      api: IMPORTED_API,
      provider,
      model: id.join("/") || provider,
      // The source's own id for the response: a later import counts it once, whichever file holds it.
      ...(turn.key ? { responseId: turn.key } : {}),
      // No total when the source did not price the request: the timeline's sum is then unknown, never this request at 0.
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: cost === undefined ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
        // Its zeros are counted in a later request of the session (the source wrote a total): known, never unmetered.
        ...(turn.folded ? { folded: true } : {}),
      },
      // A failed request's zero counts are its counts, as a live run's failed request's are.
      ...(turn.error !== undefined ? { stopReason: "error", errorMessage: turn.error } : { stopReason: turn.calls.length ? "toolUse" : "stop" }),
      timestamp: turn.at,
    },
    // A request another run of the import counts (settled kept its `mirrors`): shown here, counted there.
    ...(turn.mirrors ? { data: { mirrors: { source: turn.mirrors.source, session: turn.mirrors.sessionId } } } : {}),
  };
};

/** The entries `message` makes of a session's turns, as a transcript holds them. */
export const entriesOf = (session: Pick<Session, "turns" | "model">): EntryLike[] =>
  session.turns.map((turn) => {
    const { entry, model, data } = message(turn, session.model);
    return { kind: entry.kind, model: [model], ...(data ? { data } : {}) } as EntryLike;
  });

