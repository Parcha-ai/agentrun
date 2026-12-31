// The single length limit for text delivered as a run message (POST /v2/runs/{id}/messages and the team tool):
// measured in UTF-16 code units (JavaScript `.length`), without trimming.
export const MAX_MESSAGE = 20_000;

/** Length of `text` as the message delivery door counts it: UTF-16 code units, untrimmed. */
export const messageLength = (text: string): number => text.length;

/** Whether `text` exceeds `MAX_MESSAGE` as the message delivery door counts it. */
export const messageTooLong = (text: string): boolean => messageLength(text) > MAX_MESSAGE;
