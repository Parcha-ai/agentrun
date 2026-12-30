import { CAP_FINAL, CAP_REFUSAL_CODE, KEY_RAISE_AWAITED, SPEND_CAP_REACHED } from "@parcha/agentrun-kernel/kernel/cap";
import { BUDGET_PAUSED } from "../run-view.js";

/** The words a park refuses the request about to leave with (adapter-loop.ts). */
export const PARKED_BEFORE_SEND = "the run parked before the request could be sent";

/** Whether a refusal holds the cap's code outside its closing CAP_FINAL and outside the `code` field of the model proxy's
 *  answer, which pi keeps whole as its error: both are there for a stop for good of any reason. */
const namesCapInWords = (text: string): boolean => text.replaceAll(CAP_FINAL, "").replaceAll(`"code":"${SPEND_CAP_REACHED}"`, "").includes(SPEND_CAP_REACHED);

/** What an attached terminal is shown for a model request a park or the run's cap refused, or undefined when `text` is no
 *  such refusal. A park may be for a cap, a question, an approval or a wait, so its words name no reason. For the cap, the
 *  engine's figures are not always the cap its person set (a host may give the run a share of it), so none is shown: a
 *  refusal for room says the run paused, in the timeline's words; one no raise fixes says only that the cap stopped it.
 *  A run waiting for its host to raise its model key (KEY_RAISE_AWAITED) is said to wait for that: raising its cap alone
 *  does not send the request.
 *  A refusal that holds the code only in the closing CAP_FINAL, which ends a stop for good of any reason, names no cap.
 *  The journal, the run's read and the model keep the engine's words. */
export const capSaid = (text: unknown): string | undefined =>
  typeof text !== "string" ? undefined
    : text.includes(PARKED_BEFORE_SEND) ? "The run paused before this request was sent."
    : !text.includes(SPEND_CAP_REACHED) ? undefined
    : text.includes(CAP_REFUSAL_CODE) ? `${BUDGET_PAUSED}.`
    : text.includes(KEY_RAISE_AWAITED) ? "Paused until its host raises the run's budgets."
    : text.includes(CAP_FINAL) && !namesCapInWords(text) ? "The run stopped before this request was sent."
    : "The run's cap stopped this request.";

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null;

/** `value` as a Codex terminal is sent it: an error (`error.message`) that is a park's or a cap's refusal in capSaid's
 *  words. Walks live messages and a resume's turns alike, never their items: a tool's own error is no refusal of the run's.
 *  The input is not changed. */
export function codexCapWords<T>(value: T): T {
  if (Array.isArray(value)) return value.map(codexCapWords) as T;
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => {
    const said = key === "error" && isObject(one) ? capSaid(one.message) : undefined;
    return [key, key === "item" || key === "items" ? one : said === undefined ? codexCapWords(one) : { ...(one as Obj), message: said, ...("additionalDetails" in (one as Obj) ? { additionalDetails: null } : {}) }];
  })) as T;
}

/** `message` as a Claude terminal is sent it: the CLI's own assistant message for a refused request (model `<synthetic>`)
 *  in capSaid's words. */
export function claudeCapWords(message: Obj): Obj {
  const inner = message.message;
  if (message.type !== "assistant" || !isObject(inner) || inner.model !== "<synthetic>" || !Array.isArray(inner.content)) return message;
  const content = inner.content.map((block) => {
    const said = isObject(block) && block.type === "text" ? capSaid(block.text) : undefined;
    return said === undefined ? block : { ...block, text: said };
  });
  return { ...message, message: { ...inner, content } };
}
