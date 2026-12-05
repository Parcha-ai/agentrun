// Codex's pane: its app-server's JSON-RPC 2.0 on the attach WebSocket, one message a frame. The harness speaks it
// directly: initialize, thread/start, turn/start, turn/interrupt, thread/list, mcpServerStatus/list.
import { now, opened } from "../lib/core.mjs";

export const codex = {
  name: "codex",
  pane: "codex",
  attach: "codex",
  harness: "codex",
  word: "codex",
  caps: { join: true, reattach: true, prompt: true, tools: true, userShell: "the app-server has no person's `!` shell the harness drives", stream: true, bigOutput: true, abort: true, abortShell: "no person's shell to stop", webFetch: true, webSearch: true, toolList: true, mcpServers: true, sessions: "Codex threads are listed, not a picker the harness drives", tui: true, park: true, conversationOnJoin: true },
  tools: { read: "shell (cat)", write: "apply_patch", edit: "apply_patch", bash: "shell", web_fetch: "agentrun.web_fetch", web_search: "agentrun.web_search" },
  /** Codex's pane model: the agent's, else --codex-model (an OpenRouter-only server needs the openrouter/ prefix). */
  model: (o) => o["codex-model"],
  tui: { args: [], drawn: /Ask Codex|›/, attached: /Ask Codex|›/, idle: /Ask Codex|›/, busy: /esc to interrupt|Working/i, interrupted: /interrupted/i, leaveKeys: ["C-c", "C-c"], left: /session goes on|EXIT=/ },
  async open(c, runId, { log } = {}) {
    const ws = c.socket(runId, this.attach);
    const openMs = await opened(ws);
    const s = appServerSession(ws, { log });
    s.openMs = openMs;
    const t = now();
    // A viewer joining a live pane shares its app-server, which may answer a second initialize "Already initialized".
    const init = await s.request("initialize", { clientInfo: { name: "autoqa", title: "autoqa", version: "1" } }).then(() => "new", (e) => (/Already initialized/i.test(e.message) ? "shared" : Promise.reject(e)));
    if (init === "new") s.notify("initialized");
    s.initialized = init;
    s.firstMs = Math.round(now() - t);
    return s;
  },
};

/** The app-server over a WebSocket: request, notify, prompt (a turn on the session's thread, made at the first), abort. */
export function appServerSession(ws, { log, cwd = "/workspace" } = {}) {
  const pending = new Map();
  const listeners = new Set();
  let closed = false;
  ws.onmessage = (frame) => {
    let m;
    try { m = JSON.parse(String(frame.data)); } catch { return; }
    m._t = now();
    log?.(m);
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined) && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p(m); return; }
    // A server request (an approval): accepted; the pane's policy never asks anyway.
    if (m.id !== undefined && m.method) ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { decision: "accept" } }));
    for (const l of [...listeners]) l(m);
  };
  ws.onclose = () => { closed = true; for (const l of [...listeners]) l({ method: "_closed", _t: now() }); };
  let n = 0;
  const request = (method, params = {}, ms = 60_000) => new Promise((resolve, reject) => {
    const id = ++n;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: no answer in ${ms} ms`)); }, ms);
    pending.set(id, (m) => { clearTimeout(timer); m.error ? reject(new Error(`${method}: ${JSON.stringify(m.error).slice(0, 300)}`)) : resolve(m.result); });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
  const notify = (method, params = {}) => ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  let threadId;
  let turnId;
  const thread = async () => {
    if (threadId) return threadId;
    const t = now();
    const res = await request("thread/start", { cwd });
    threadId = res?.thread?.id;
    session.threadStartMs = Math.round(now() - t);
    return threadId;
  };
  const toolName = (item) => item.type === "commandExecution" ? "bash" : item.type === "fileChange" ? "apply_patch" : item.type === "mcpToolCall" ? `${item.server}.${item.tool}` : item.type === "webSearch" ? "web_search(native)" : item.type;
  const prompt = async (text, { timeoutMs = 240_000, during } = {}) => {
    const id = await thread();
    return new Promise((resolve) => {
      const began = now();
      const r = { ttftMs: null, firstTextMs: null, turnMs: null, tools: [], text: "", errors: [], aborted: false, source: "rpc" };
      const started = new Map();
      const finish = (why) => { listeners.delete(l); clearTimeout(timer); r.turnMs = Math.round(now() - began); r.end = why; resolve(r); };
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      const l = (m) => {
        const at = Math.round(m._t - began);
        const p = m.params ?? {};
        if (m.method === "turn/started") turnId = p.turn?.id ?? turnId;
        if (/^item\/(agentMessage\/delta|reasoning\/(summaryTextDelta|textDelta))$/.test(m.method ?? "") && r.ttftMs === null) r.ttftMs = at;
        if (m.method === "item/agentMessage/delta") { if (r.firstTextMs === null) r.firstTextMs = at; r.text += p.delta ?? ""; }
        if (m.method === "item/started" && p.item) started.set(p.item.id, { at: m._t, deltas: [] });
        if ((m.method === "item/commandExecution/outputDelta" || m.method === "item/mcpToolCall/progress") && started.has(p.itemId)) started.get(p.itemId).deltas.push(Math.round(m._t - started.get(p.itemId).at));
        if (m.method === "item/completed" && p.item && !["userMessage", "agentMessage", "reasoning"].includes(p.item.type)) {
          const s = started.get(p.item.id);
          const srv = typeof p.item.completedAtMs === "number" && typeof p.item.startedAtMs === "number" ? p.item.completedAtMs - p.item.startedAtMs : (p.item.durationMs ?? null);
          const out = String(p.item.aggregatedOutput ?? p.item.result?.content?.map?.((x) => x.text ?? "").join("\n") ?? "");
          r.tools.push({ name: toolName(p.item), serverMs: srv, ms: srv || (s ? Math.round(m._t - s.at) : srv), clientMs: s ? Math.round(m._t - s.at) : null, isError: !!p.item.error || (p.item.status && !/completed|success/i.test(p.item.status)) || (typeof p.item.exitCode === "number" && p.item.exitCode !== 0), command: p.item.command, exitCode: p.item.exitCode, updates: s?.deltas.length ?? 0, updateTimes: s?.deltas.slice(0, 40) ?? [], text: out.slice(0, 30000), textLen: out.length });
        }
        if (m.method === "error") r.errors.push(JSON.stringify(p).slice(0, 300));
        if (m.method === "turn/completed") { if (p.turn?.status === "interrupted") r.aborted = true; else if (p.turn?.status && p.turn.status !== "completed") r.errors.push(`turn ${p.turn.status} ${JSON.stringify(p.turn.error ?? "").slice(0, 200)}`); finish("turn/completed"); }
        if (m.method === "_closed") finish("socket closed");
        during?.(m, { at, began });
      };
      listeners.add(l);
      request("turn/start", { threadId: id, input: [{ type: "text", text }] }).then((res) => { turnId = res?.turn?.id ?? turnId; }).catch((e) => { r.errors.push(e.message); finish("refused"); });
    });
  };
  const abort = async () => { const t = now(); await request("turn/interrupt", { threadId, turnId }); return { ackMs: Math.round(now() - t) }; };
  const conversation = async () => ({ id: threadId });
  /** Goes on with another viewer's thread (a joiner's view of the same conversation): thread/resume subscribes this
   *  connection to its notifications. */
  const resume = async (id) => { const t = now(); const res = await request("thread/resume", { threadId: id }); threadId = res?.thread?.id ?? id; return { ok: threadId === id, ms: Math.round(now() - t) }; };
  const conversations = async () => { const res = await request("thread/list", {}); return (res?.data ?? res?.threads ?? []).map((x) => x.id); };
  const mcpServers = async () => { const res = await request("mcpServerStatus/list", {}); return (res?.data ?? res?.servers ?? []).map((x) => x.name ?? x.id); };
  const newConversation = async () => { threadId = undefined; const t = now(); await thread(); return { ok: !!threadId, ms: Math.round(now() - t) }; };
  const close = () => { try { ws.close(); } catch {} };
  const session = { request, notify, prompt, abort, conversation, resume, conversations, mcpServers, newConversation, close, listeners, get closed() { return closed; } };
  return session;
}
