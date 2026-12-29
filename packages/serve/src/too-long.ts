import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { providerStatus } from "./key-refusal.js";
import { ADAPTER_API, IMPORTED_API } from "./message-api.js";
import type { EntryLike } from "./timeline/index.js";

/** What a person reads where a provider refused a pi request for its length: the refusal pi-durable compacts after, at
 *  most once a request, and the one a run ends on when that was not enough. */
export const TOO_LONG = "The conversation is longer than its model takes. Pi summarises its older part once. If it is still too long then, Pi stops.";

/** `message`'s words for a person when its request was refused by the provider for its length (TOO_LONG), by pi's own test
 *  for it, which its summary follows. Undefined for any other answer, for one pi did not ask for (a CLI harness's turn, an
 *  imported session's), whose program says its own words, and for a request the host itself did not send, whose words are
 *  the host's (port-models.ts roomRefusal). The journal keeps the provider's words. */
export function tooLongWords(message: object): string | undefined {
  const { api, stopReason, refusal } = message as { api?: unknown; stopReason?: unknown; refusal?: unknown };
  return api !== ADAPTER_API && api !== IMPORTED_API && stopReason === "error" && refusal === undefined && isContextOverflow(message as AssistantMessage) ? TOO_LONG : undefined;
}

/** The first line of a provider's words, out of the JSON body and the status its client puts before them. */
function providerWords(errorMessage: string): string {
  const at = errorMessage.indexOf("{");
  let said: unknown;
  try {
    const body = at < 0 ? undefined : JSON.parse(errorMessage.slice(at)) as { message?: unknown; error?: { message?: unknown } } | null;
    said = body?.error?.message ?? body?.message;
  } catch { /* no JSON body: its words as they are */ }
  return (typeof said === "string" && said.trim() ? said : errorMessage.replace(/^\d{3}:?\s+/, "")).trim().split("\n", 1)[0]!;
}

/** `entries` with the words a person reads for each such refusal in `shownError`, for the timeline to show: ours, then the
 *  provider's own, after its status, which a failed run's read takes from that row (end-evidence.ts modelFailureOf). The
 *  page builds the timeline's source by itself, so it is handed the words and never reads pi's test. */
export function withTooLongWords(entries: readonly EntryLike[]): EntryLike[] {
  return entries.map((entry) => {
    if (!entry.model?.some((message) => tooLongWords(message) !== undefined)) return entry;
    return { ...entry, model: entry.model.map((message) => {
      const words = tooLongWords(message);
      if (words === undefined) return message;
      const { errorMessage } = message as { errorMessage: string };
      const status = providerStatus(errorMessage);
      return { ...message, shownError: `${status === undefined ? "" : `${status}: `}${words} The provider's words: ${providerWords(errorMessage)}` };
    }) };
  });
}
