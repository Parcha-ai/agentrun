import type { IncomingMessage } from "node:http";
import { ApiError } from "./errors.js";

/** The path as sent, up to the first question mark. Keep escapes, dots and repeated slashes. */
export const rawPathOf = (req: IncomingMessage): string => (req.url ?? "/").split("?")[0]!;

/** Decode a matched parameter, keeping the file-path refusal for workspace disk files. */
export function decodeRouteParam(raw: string, operation: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    const file = operation === "readWorkspaceDiskFile" || operation === "writeWorkspaceDiskFile" || operation === "deleteWorkspaceDiskFile";
    throw new ApiError(file ? "invalid_file_path" : "bad_request", "the path is not percent-encoded right");
  }
}

/** HTML uses a case-insensitive word-boundary match, even for text/html;q=0. */
export const acceptsHtml = (req: IncomingMessage): boolean => /\btext\/html\b/i.test(String(req.headers.accept ?? ""));

/** Admission and the timeline both look for a literal, case-sensitive text/event-stream substring. */
export const acceptsEventStream = (req: IncomingMessage): boolean => String(req.headers.accept ?? "").includes("text/event-stream");
