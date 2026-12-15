import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

/** A fresh controller for this reply. It aborts when this request, response or socket closes. */
export function abortOnClose(target: IncomingMessage | ServerResponse | Duplex) {
  const controller = new AbortController();
  target.once("close", () => controller.abort());
  return controller;
}

export function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  sendJson(res, status, JSON.stringify(body), headers);
}
/** `json`, an answer already written as JSON. */
export function sendJson(res: ServerResponse, status: number, json: string | Buffer, headers: Record<string, string | string[]> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  res.end(json);
}
