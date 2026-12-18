// Only a server beside the runner can sign a run image. Unlike text asks, pixels never travel through settings.
// Admission covers queued and in-flight work, including the child's call to its runner. The tool never awaits it.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fetch as post } from "undici";
import { unattachable } from "./attach-images.js";
import type { Redact } from "./runner/redact.js";
import { signatureOf } from "./standard-webhooks.js";
import type { LaunchHook } from "./trigger-launch-hook.js";
import { imageHoldsSecret, warmImageCheck } from "./workspace/held-files.js";

type Image = { readonly data: string; readonly mimeType: string };
type Tool = "read" | "computer_screenshot";
type Uncovered = "native_browser" | "host_browser" | "javascript" | "python" | "other_host";
type Source = Tool | Uncovered;
type Outcome = "sent" | "unsupported" | "failed" | "cancelled" | "busy" | "oversize" | "invalid" | "withheld" | "malformed" | "not_covered";
export type ImageChannel = "standalone" | "unsupported" | ((tool: Tool, image: Image) => Promise<unknown>);
export interface RunImages {
  readonly channel: "standalone" | "unsupported" | "available";
  observe(tool: string, images: readonly Image[]): void;
  uncovered(source: Uncovered, count: number): void;
}

const MiB = 1024 * 1024;
const MAX_IMAGE = 4 * MiB;
const POST_MS = 3000;
const pending = { count: 0, bytes: 0 };
const byRun = new Map<string, typeof pending>();

function reserve(id: string, bytes: number) {
  const own = byRun.get(id) ?? { count: 0, bytes: 0 };
  if (own.count >= 4 || own.bytes + bytes > 8 * MiB || pending.count >= 16 || pending.bytes + bytes > 32 * MiB) return;
  byRun.set(id, own);
  for (const usage of [own, pending]) {
    usage.count++;
    usage.bytes += bytes;
  }
  return () => {
    for (const usage of [own, pending]) {
      usage.count--;
      usage.bytes -= bytes;
    }
    if (!own.count) byRun.delete(id);
  };
}

type Server = { hook?: LaunchHook; stop: AbortController };
const servers = new Map<string, Server>();
function key(data: string) {
  try {
    return realpathSync(resolve(data));
  } catch {
    return resolve(data);
  }
}

/** The server keeps the hook and its signing key. The run only knows whether its runner accepts image posts. */
export function besideRunImages(data: string, hook?: LaunchHook) {
  const server = { ...(hook ? { hook } : {}), stop: new AbortController() };
  const dir = key(data);
  servers.set(dir, server);
  return async () => {
    if (servers.get(dir) === server) servers.delete(dir);
    server.stop.abort();
  };
}

async function send(hook: LaunchHook, runId: string, tool: Tool, image: Image, stop: AbortSignal): Promise<Outcome> {
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.toString("base64") !== image.data || unattachable(image)) return "invalid";
  const id = "img_" + randomUUID().replaceAll("-", "");
  const metadata = {
    kind: "run_image", event_id: id, run_id: runId, tool,
    mime_type: image.mimeType, size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const body = Buffer.concat([Buffer.from(JSON.stringify(metadata) + "\n"), bytes]);
  const timestamp = String(Math.floor(Date.now() / 1000));
  // A sibling of the launch hook. Never propagate its query, or follow a redirect with the signed body.
  const url = new URL(hook.url);
  url.pathname = url.pathname.replace(/[^/]+\/?$/, "run-image");
  if (url.pathname === "/") url.pathname = "/run-image";
  url.search = url.hash = "";
  const signal = AbortSignal.any([stop, AbortSignal.timeout(POST_MS), ...(hook.bound ? [hook.bound(POST_MS)] : [])]);
  const res = await post(url, {
    method: "POST", redirect: "manual", signal, body,
    headers: {
      "content-type": "application/octet-stream", "user-agent": "agentrun-serve-run-image/1",
      "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signatureOf(hook.secret, id, timestamp, body),
    },
  });
  await res.body?.cancel().catch(() => undefined);
  return res.status === 404 ? "unsupported" : res.ok ? "sent" : "failed";
}

interface Deps {
  readonly data: string;
  readonly env: NodeJS.ProcessEnv;
  readonly log?: (line: string) => void;
  readonly imageChannel?: ImageChannel;
  readonly redact: Redact;
}

export function runImagesFor(deps: Deps, runId: string, signal?: AbortSignal, child = false): RunImages | undefined {
  if (deps.env.AGENTRUN_RUN_IMAGE_GUARD?.trim() !== "shadow") return;
  const heldValues = deps.redact.heldValues;
  const relay = deps.imageChannel;
  // A short-lived child closes its relay at run end. Start its worker while the run starts.
  if (typeof relay === "function" && heldValues) warmImageCheck();
  const server = relay ? undefined : servers.get(key(deps.data));
  const channel = typeof relay === "function" ? "available" : relay ?? (!server ? "standalone" : server.hook ? "available" : "unsupported");
  const runner = channel === "standalone" ? "standalone" : child || relay ? "child" : "local";
  const stop = AbortSignal.any([...(signal ? [signal] : []), ...(server ? [server.stop.signal] : [])]);
  const record = (source: Source, outcome: Outcome, count = 1) => {
    if (!count) return;
    try {
      deps.log?.("run_image_observation runner=" + runner + " source=" + source + " outcome=" + outcome + " count=" + count);
    } catch {
      // A closed log cannot change the tool's answer.
    }
  };
  const enqueue = (tool: Tool, image: Image) => {
    if (channel !== "available" || !heldValues) return record(tool, "unsupported");
    if (stop.aborted) return record(tool, "cancelled");
    // Keep only the two immutable strings, even when a tool reuses its image object after returning.
    const { data, mimeType } = image;
    if (typeof data !== "string" || typeof mimeType !== "string") return record(tool, "malformed");
    if (!data || mimeType.length > 32) return record(tool, "invalid");
    if (data.length > 4 * Math.ceil(MAX_IMAGE / 3)) return record(tool, "oversize");
    const size = Buffer.byteLength(data, "base64");
    if (size > MAX_IMAGE) return record(tool, "oversize");
    const release = reserve(runId, size);
    if (!release) return record(tool, "busy");
    setImmediate(async () => {
      try {
        if (stop.aborted) return record(tool, "cancelled");
        // Check before either a child relay or a signed POST. The signing host checks its own held values too.
        if (await imageHoldsSecret(data, heldValues())) return record(tool, "withheld");
        if (stop.aborted) return record(tool, "cancelled");
        if (typeof relay === "function") {
          await relay(tool, { data, mimeType });
        } else if (server?.hook) {
          record(tool, await send(server.hook, runId, tool, { data, mimeType }, stop));
        }
      } catch {
        record(tool, stop.aborted ? "cancelled" : "failed");
      } finally {
        release();
      }
    });
  };
  return {
    channel,
    uncovered: (source, count) => record(source, "not_covered", count),
    observe(tool, images) {
      if (tool !== "read" && tool !== "computer_screenshot") return record("other_host", "not_covered", images.length);
      if (!Array.isArray(images)) return record(tool, "malformed");
      for (const image of images) {
        try {
          enqueue(tool, image);
        } catch {
          // An unreadable block must leave the tool answer and the other observations intact.
          record(tool, "malformed");
        }
      }
    },
  };
}

/** The runner takes only the two tools and an image. The observer already holds the claim's identity. */
export function imageFromChild(observer: RunImages | undefined, tool: unknown, value: unknown): void {
  if (observer?.channel !== "available" || (tool !== "read" && tool !== "computer_screenshot")) return;
  const { data, mimeType } = (value ?? {}) as Partial<Image>;
  if (typeof data === "string" && typeof mimeType === "string") observer.observe(tool, [{ data, mimeType }]);
}
