import { createHash } from "node:crypto";
import { fetch as post } from "undici";
import { signedRequest } from "./standard-webhooks.js";
import { launchHookFrom, LAUNCH_HOOK_TIMEOUT_MS, type LaunchHook } from "./trigger-launch-hook.js";
import { isDeepStrictEqual } from "node:util";
import type { Coverage, ToolHost } from "./tool-admission.js";
import type { Candidate, Receipt } from "./store/tool-admission.js";

export function retryableToolStatus(status: number) {
  return status < 400 || status >= 500 || status === 408 || status === 425 || status === 429;
}

/** A trusted install supplies the endpoint. No redirects, implicit retries or
 * tool arguments. Explicit recovery signs the same candidate and message id. */
export function toolHost(config: LaunchHook, fetch = post, now = Date.now): ToolHost {
  const target = launchHookFrom(config);
  if (!target) throw new Error("tool host missing");
  const { url, secret } = target;
  async function request<T>(hook: keyof ToolHost, input: Candidate | Receipt, stop: AbortSignal): Promise<T> {
    const body = JSON.stringify({ hook, body: input });
    const id = createHash("sha256").update(JSON.stringify([hook, input.decision_id,
      ...("sequence" in input ? [input.call_id, input.sequence] : [])])).digest("hex");
    const headers = signedRequest(secret, id, String(Math.floor(now() / 1000)), body, "agentrun-serve-tools/1");
    const signal = AbortSignal.any([stop, AbortSignal.timeout(LAUNCH_HOOK_TIMEOUT_MS)]);
    const response = await fetch(url, { method: "POST", body, headers, signal, redirect: "manual" });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      const { status } = response;
      const message = status === 409 ? "tool host fingerprint conflict" : `tool host answered ${status}`;
      throw Object.assign(new Error(`${hook}: ${message}`), { status, hook, retryable: retryableToolStatus(status) });
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 1 << 20) throw new Error("tool host response too large");
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("invalid tool host response");
    }
  }
  return {
    async assessTool(c, signal) {
      type Retirement = { coverage_status?: "retired"; retired: true; replayed: true; decision_id: string; call_id?: string; call_ids?: string[] };
      const reply = await request<Coverage | Retirement | { coverage_status: "retired" }>("assessTool", c, signal);
      if (!("retired" in reply)) {
        if (reply.coverage_status === "retired") throw new Error("invalid retirement");
        return reply;
      }
      if (reply.coverage_status !== undefined && reply.coverage_status !== "retired") throw new Error("invalid retirement");
      const bound = "items" in c ? !("call_id" in reply) && isDeepStrictEqual(reply.call_ids, c.items.map(i => i.call_id))
        : !("call_ids" in reply) && reply.call_id === c.call_id;
      if (!bound || reply.decision_id !== c.decision_id || reply.retired !== true || reply.replayed !== true) throw new Error("invalid retirement");
      return { decision_id: c.decision_id, coverage_status: "retired", replayed: true } as const;
    },
    toolOutcome: (event, signal) => request("toolOutcome", event, signal),
  };
}
