// The harness's plumbing: clocks, masking, stats, the token (read by name, never printed), the HTTP API and the attach
// WebSocket's URL. Nothing here knows a pane kind.
import { appendFileSync, readFileSync } from "node:fs";

export const now = () => performance.now();
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Masks anything that looks like a key or token before it is logged or written. */
export const mask = (text) => String(text).replace(/(ar_|sk-|key_|ghs_|ghp_)[A-Za-z0-9_-]{6,}/g, "$1***").replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, "$1***");

export function stats(values) {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const q = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))];
  return { n: v.length, min: v[0], p50: q(0.5), p90: q(0.9), max: v[v.length - 1] };
}

/** The API token: from the env variable named `tokenEnv`, or the line NAME=VALUE of `tokenFile` for NAME `tokenVar`. */
export function loadToken({ tokenFile, tokenVar = "AGENTRUN_TOKEN", tokenEnv }) {
  if (tokenEnv) {
    const value = process.env[tokenEnv];
    if (!value) throw new Error(`no ${tokenEnv} in the environment`);
    return value.trim();
  }
  if (!tokenFile) throw new Error("give --token-env VAR or --token-file FILE");
  for (const line of readFileSync(tokenFile, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m && m[1] === tokenVar) return m[2].trim().replace(/^['"]|['"]$/g, "");
  }
  throw new Error(`no ${tokenVar} in ${tokenFile}`);
}

/** The server's API on `base` (with or without /v2) as `token`: api(method, path, body), the attach URL, a handshake probe. */
export function client({ base, token, ledger }) {
  const v2 = base.replace(/\/$/, "") + (/\/v2$/.test(base.replace(/\/$/, "")) ? "" : "/v2");
  const api = async (method, path, body, { timeoutMs = 60_000 } = {}) => {
    const t = now();
    try {
      const res = await fetch(v2 + path, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      let json;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
      return { status: res.status, ok: res.ok, json, ms: Math.round(now() - t) };
    } catch (e) {
      return { status: 0, ok: false, json: { error: { message: String(e?.message ?? e) } }, ms: Math.round(now() - t) };
    }
  };
  const wsUrl = (runId, attach) => `${v2.replace(/^http/, "ws")}/runs/${encodeURIComponent(runId)}/attach/${attach}`;
  const socket = (runId, attach) => new WebSocket(wsUrl(runId, attach), { headers: { authorization: `Bearer ${token}` } });
  /** One handshake: 101 when the session is up, the refusal's status otherwise (404 before it is). */
  const probe = (runId, attach) => new Promise((resolve) => {
    const ws = socket(runId, attach);
    const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(0); }, 20_000);
    ws.onopen = () => { clearTimeout(timer); ws.close(); resolve(101); };
    ws.onerror = (e) => { clearTimeout(timer); const m = /(\d{3})/.exec(String(e?.message ?? "")); resolve(m ? Number(m[1]) : -1); };
  });
  const record = (line) => { if (ledger) appendFileSync(ledger, `${line} ${new Date().toISOString()}\n`); };
  return { api, wsUrl, socket, probe, record, token, base: v2 };
}

/** Opens `ws`; resolves the ms it took, rejects on an error or after `ms`. */
export function opened(ws, ms = 120_000) {
  const t = now();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`attach timed out (${ms} ms)`)), ms);
    ws.onopen = () => { clearTimeout(timer); resolve(Math.round(now() - t)); };
    ws.onerror = (e) => { clearTimeout(timer); reject(new Error(`attach failed: ${e?.message ?? e}`)); };
  });
}

/** Polls `fn` until it returns a truthy value or `ms` passes; the value or null. */
export async function until(fn, ms, every = 250) {
  const end = now() + ms;
  while (now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(every);
  }
  return null;
}
