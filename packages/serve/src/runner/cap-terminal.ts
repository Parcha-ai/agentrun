import { SPEND_CAP_REACHED } from "@parcha/agentrun-kernel/kernel/cap";

/** What an attached terminal is shown for a model request the run's cap refused: the engine's figures are not the
 *  customer's cap, so it says only that the run paused. The journal, the run's read and the model keep the engine's words. */
export const PAUSED_AT_CAP = "Paused at the run's cap.";

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null;

/** `value` as a Codex terminal is sent it: an error (`error.message`) that carries the cap's code says PAUSED_AT_CAP.
 *  Walks live messages and a resume's turns alike; the input is not changed. */
export function codexCapWords<T>(value: T): T {
  if (Array.isArray(value)) return value.map(codexCapWords) as T;
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, key === "error" && isObject(one) && typeof one.message === "string" && one.message.includes(SPEND_CAP_REACHED) ? { ...one, message: PAUSED_AT_CAP, ...("additionalDetails" in one ? { additionalDetails: null } : {}) } : codexCapWords(one)])) as T;
}

/** `message` as a Claude terminal is sent it: the CLI's own assistant message for a refused request (model `<synthetic>`)
 *  whose text carries the cap's code says PAUSED_AT_CAP. */
export function claudeCapWords(message: Obj): Obj {
  const inner = message.message;
  if (message.type !== "assistant" || !isObject(inner) || inner.model !== "<synthetic>" || !Array.isArray(inner.content)) return message;
  const content = inner.content.map((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" && block.text.includes(SPEND_CAP_REACHED) ? { ...block, text: PAUSED_AT_CAP } : block));
  return { ...message, message: { ...inner, content } };
}
