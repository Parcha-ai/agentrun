import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";

/** What a person reads where a provider refused a pi request for its length: the refusal pi-durable compacts after, at
 *  most once a request, and the one a run ends on when that was not enough. */
export const TOO_LONG = "The conversation is longer than its model takes. Pi summarises its older part once. If it is still too long then, Pi stops.";

/** `message`'s words for a person when its request was refused by the provider for its length (TOO_LONG), by pi's own test
 *  for it, which its summary follows. Undefined for any other answer, and for a request the host itself did not send, whose
 *  words are the host's (port-models.ts roomRefusal). The journal keeps the provider's words. */
export function tooLongWords(message: object): string | undefined {
  const { stopReason, refusal } = message as { stopReason?: unknown; refusal?: unknown };
  return stopReason === "error" && refusal === undefined && isContextOverflow(message as AssistantMessage) ? TOO_LONG : undefined;
}
