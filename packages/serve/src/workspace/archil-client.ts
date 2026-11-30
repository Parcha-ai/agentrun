// Public SDK disk/image objects retain their serializers and safe retry rules. Their transport is the process's
// fetch, so Node's installed proxy, NO_PROXY and TLS trust also govern Archil. No SDK private field is changed.
import { ArchilApiError, Disks, Images, USER_AGENT } from "disk";
import { controlOf, scrub } from "./archil-mount-credential.js";

type ApiClient = ConstructorParameters<typeof Disks>[0];
type Init = {
  params?: { path?: Record<string, unknown>; query?: Record<string, unknown>; header?: Record<string, string> };
  body?: unknown;
  signal?: AbortSignal;
};
type ExecBody = {
  command: string;
  disks: Record<string, { disk: string; subdirectory: string; queueMs: number; readOnly: false; conditional: false }>;
  imageId?: string;
  baseImage?: string;
  network?: { egress: { default: "deny" } };
};

/** The endpoints are selected and validated by the workspace; credentials may reach only these exact origins and
 * their base paths. Raw SDK object requests are limited to S3, and API requests to the control plane. */
export function archilClient(options: { apiKey: string; region: string; s3BaseUrl: string; baseUrl?: string; signal?: AbortSignal }) {
  const control = new URL(controlOf({ ...options, key: () => options.apiKey })), s3 = new URL(options.s3BaseUrl);
  for (const url of [control, s3]) if (url.username || url.password || url.search || url.hash)
    throw new Error("an Archil endpoint must not contain credentials, a query or a fragment");
  const base = control.href.replace(/\/+$/, "");
  const send = (endpoint: URL, target: string, method: string, extra: Record<string, string> = {}, body?: string | Uint8Array | ArrayBuffer, timeoutMs = 60_000, callerSignal?: AbortSignal) => {
    const url = new URL(target), prefix = endpoint.pathname.replace(/\/+$/, "");
    if (url.origin !== endpoint.origin || url.username || url.password || url.hash ||
      (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)))
      throw new Error("an Archil request must stay within its configured endpoint");
    const headers = new Headers(extra);
    headers.delete("Proxy-Authorization");
    headers.set("Authorization", `Bearer ${options.apiKey}`);
    headers.set("User-Agent", USER_AGENT);
    // The same signal governs response-body consumption after fetch has returned its headers.
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : []), ...(callerSignal ? [callerSignal] : [])]);
    signal.throwIfAborted();
    return fetch(url, { method, headers, signal, redirect: "error", ...(body === undefined ? {} : { body: body instanceof Uint8Array ? Uint8Array.from(body) : body }) });
  };
  const call = async (method: string, path: string, init: Init = {}) => {
    if (!path.startsWith("/api/")) throw new Error("an Archil API request must name its control-plane API path");
    const rendered = path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
      const value = init.params?.path?.[name];
      if (value === undefined) throw new Error("an Archil API path parameter is missing");
      return encodeURIComponent(String(value));
    });
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(init.params?.query ?? {}))
      for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined && item !== null) query.append(name, String(item));
    const headers = { ...init.params?.header, ...(init.body === undefined ? {} : { "Content-Type": "application/json" }) };
    const response = await send(control, `${base}${rendered}${query.size ? `?${query}` : ""}`, method, headers,
      init.body === undefined ? undefined : JSON.stringify(init.body),
      // Exec may run for 300 seconds, in addition to its mount queue and response grace.
      path === "/api/exec" ? 360_000 + Math.max(0, ...Object.values((init.body as ExecBody).disks).map(disk => disk.queueMs)) : 60_000, init.signal);
    if (response.status === 204 || response.headers.get("content-length") === "0") {
      await response.body?.cancel();
      return response.ok ? { data: undefined, response } : { error: undefined, response };
    }
    const text = await response.text();
    const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return text; } };
    let value = parse(text);
    if (!response.ok || value && typeof value === "object" && "success" in value && value.success === false)
      value = parse(scrub(text, [options.apiKey]));
    return response.ok ? { data: value, response } : { error: value, response };
  };
  const client: ApiClient = {
    GET: ((path: string, init?: Init) => call("GET", path, init)) as ApiClient["GET"],
    PUT: ((path: string, init?: Init) => call("PUT", path, init)) as ApiClient["PUT"],
    POST: ((path: string, init?: Init) => call("POST", path, init)) as ApiClient["POST"],
    DELETE: ((path: string, init?: Init) => call("DELETE", path, init)) as ApiClient["DELETE"],
    PATCH: ((path: string, init?: Init) => call("PATCH", path, init)) as ApiClient["PATCH"],
    raw: async (method, url, init) => {
      const response = await send(s3, url, method, init?.headers, init?.body);
      if (response.ok) return response;
      // SDK errors include the S3 response body. Provider diagnostics must never echo the credential.
      const headers = new Headers(response.headers); headers.delete("content-length");
      return new Response(scrub(await response.text(), [options.apiKey]), { status: response.status, statusText: response.statusText, headers });
    },
  };
  return {
    disks: new Disks(client, options.region, s3.href.replace(/\/+$/, "")),
    images: new Images(client),
    // One attempt: once a command may have reached Archil, a lost answer is not permission to run it again.
    exec: async (body: ExecBody): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      const result = await client.POST("/api/exec", { body });
      const envelope = result.data;
      if (envelope?.success && envelope.data) return envelope.data;
      const error = (result.error ?? envelope) as { error?: unknown; code?: unknown } | undefined;
      throw new ArchilApiError(typeof error?.error === "string" ? error.error : "Archil did not return an execution result", result.response.status,
        typeof error?.code === "string" ? error.code : undefined);
    },
  };
}
