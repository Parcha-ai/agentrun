import { dialAt, type OAuthNetwork } from "./mcp-oauth.js";

// Loaded together with this reader by the calendar's existing lazy network import.
export { calendarAt, systemNetwork } from "./mcp-oauth.js";

type Approval = { address: string | undefined } | { refused: string; unresolved?: true };
type Refusal = Extract<Approval, { refused: string }>;
type Stage = "approval" | "dial" | "answer";
const FOLLOW = Symbol("follow redirect");
type Follow = (next: () => URL, overLimit: () => Error) => typeof FOLLOW;

type GuardedRead<T> = {
  network: OAuthNetwork;
  signal: AbortSignal;
  maxRedirects: number;
  approve(url: URL): Promise<Approval>;
  refused(refusal: Refusal): Error;
  request(url: URL): Pick<RequestInit, "method" | "headers">;
  answer(response: Response, url: URL, follow: Follow): Promise<T | typeof FOLLOW>;
  failure(url: URL, stage: Stage, error: unknown): unknown;
};

/** Read one URL at a time. Each dial consumes the approval of that exact hop. */
export async function guardedRead<T>(url: URL, read: GuardedRead<T>): Promise<T> {
  for (let hops = 0; ; hops += 1) {
    let stage: Stage = "approval";
    try {
      const href = url.href;
      const approved = await read.approve(url);
      stage = "answer";
      if ("refused" in approved) throw read.refused(approved);
      stage = "dial";
      const response = await dialAt(read.network, approved.address)(href, { ...read.request(url), redirect: "manual", signal: read.signal });
      stage = "answer";
      const answer = await read.answer(response, url, (next, overLimit) => {
        if (hops >= read.maxRedirects) throw overLimit();
        url = next();
        return FOLLOW;
      });
      if (answer !== FOLLOW) return answer;
    } catch (error) {
      throw read.failure(url, stage, error);
    }
  }
}

/** Consume through the byte limit. The caller chooses how to report overflow and read errors. */
export async function boundedRead(response: Response, limit: number, overflow: () => Error, interrupted?: (error: unknown) => Error): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  try {
    for (; reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > limit) {
        if (!interrupted) await reader.cancel().catch(() => undefined);
        throw overflow();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (!interrupted) throw error;
    await reader?.cancel().catch(() => undefined);
    throw interrupted(error);
  }
  return Buffer.concat(chunks);
}
