import type { IncomingMessage } from "node:http";
import { ApiError } from "./errors.js";
import { isObject, type Json } from "./validate.js";

export const MAX_BODY = 1 << 20;

/** The body's bytes, at most `max` of them. Past it, 413 naming `limit`: the capabilities' `limits` field that states
 *  `max` (max_body_bytes, or a route's own, as the fal quote's fal_quote_max_body_bytes). */
export async function bytesOf(req: IncomingMessage, max = MAX_BODY, limit = "max_body_bytes"): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  // An oversized body is read to its end before the refusal, so the client gets the answer and not a reset; what was
  // kept of it is let go once it is past `max`, so an oversized body holds no more than `max` at any point, then none.
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= max) chunks.push(chunk as Buffer);
    else if (chunks.length > 0) chunks.length = 0;
  }
  if (size > max) throw new ApiError("payload_too_large", `the body is over ${max} bytes`, { details: { limit } });
  return Buffer.concat(chunks);
}

/** Whether `req`'s body is JSON by its Content-Type: a media type's case is no part of it (RFC 9110 8.3.1). */
export const jsonBody = (req: IncomingMessage): boolean => String(req.headers["content-type"] ?? "").trim().toLowerCase().startsWith("application/json");

export function jsonObjectOf(bytes: Buffer): Json {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8") || "null");
  } catch {
    throw new ApiError("bad_request", "the body is not JSON");
  }
  if (!isObject(value)) throw new ApiError("bad_request", "the body is not a JSON object");
  return value;
}
