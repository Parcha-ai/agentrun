// pi's pane: `pi --mode rpc` on the runner, its JSON lines on the attach WebSocket (one per frame). The harness speaks
// pi's RPC directly: prompt, bash (a person's `!command`), abort, abort_bash, get_state, get_messages, new_session.
import { now, opened } from "../lib/core.mjs";

export const pi = {
  name: "pi",
  pane: "pi",
  attach: "pi",
  harness: "pi",
  word: "pi",
  /** What the harness can drive on this kind; a string is why not (the check is SKIP with it). */
  caps: { join: true, reattach: true, prompt: true, tools: true, userShell: true, stream: true, bigOutput: true, abort: true, abortShell: true, webFetch: true, webSearch: true, toolList: true, mcpServers: "pi has no RPC that lists its MCP servers: read from its tool list", sessions: true, tui: true, park: true, conversationOnJoin: true },
  /** How the model names each tool, for prompts that ask for one call. */
  tools: { read: "read", write: "write", edit: "edit", bash: "bash", web_fetch: "mcp__agentrun__web_fetch", web_search: "mcp__agentrun__web_search" },
  model: (o) => o["pi-model"],
  tui: { args: [], drawn: /\/help for keys/, attached: /% context/, idle: /% context/, busy: /Working\./, interrupted: /aborted/i, leaveKeys: ["C-d"], left: /session goes on/ },
  async open(c, runId, { log } = {}) {
    const ws = c.socket(runId, this.attach);
    const openMs = await opened(ws);
    const s = rpcSession(ws, { log });
    s.openMs = openMs;
    const t = now();
    const st = await s.ask({ type: "get_messages" });
    s.firstMs = Math.round(now() - t);
    s.messages = st.data?.messages?.length ?? 0;
    return s;
  },
};

/** pi's RPC over a WebSocket-shaped socket: ask, prompt (timed), shell (`!`), abort, toolNames, conversation, close. */
export function rpcSession(ws, { log } = {}) {
  const listeners = new Set();
  const events = [];
  let closed = false;
  ws.onmessage = (frame) => {
    let ev;
    try { ev = JSON.parse(String(frame.data)); } catch { return; }
    ev._t = now();
    events.push(ev);
    if (events.length > 20000) events.splice(0, 10000);
    log?.(ev);
    for (const l of [...listeners]) l(ev);
  };
  ws.onclose = () => { closed = true; for (const l of [...listeners]) l({ type: "_closed", _t: now() }); };
  let n = 0;
  const send = (cmd) => ws.send(JSON.stringify(cmd));
  const ask = (cmd, ms = 60_000) => new Promise((resolve, reject) => {
    const id = `qa-${Date.now()}-${++n}`;
    const timer = setTimeout(() => { listeners.delete(l); reject(new Error(`${cmd.type}: no answer in ${ms} ms`)); }, ms);
    const l = (ev) => { if (ev.type === "response" && ev.id === id) { clearTimeout(timer); listeners.delete(l); resolve(ev); } };
    listeners.add(l);
    send({ ...cmd, id });
  });
  const prompt = (message, { timeoutMs = 240_000, during } = {}) => new Promise((resolve) => {
    const began = now();
    const r = { ttftMs: null, firstTextMs: null, turnMs: null, tools: [], text: "", errors: [], aborted: false, source: "rpc" };
    const starts = new Map();
    let endedAt = null;
    let settle;
    const finish = (why) => { listeners.delete(l); clearTimeout(timer); clearTimeout(settle); r.turnMs = Math.round((endedAt ?? now()) - began); r.end = why; resolve(r); };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    const l = (ev) => {
      const at = Math.round(ev._t - began);
      if (ev.type === "message_update") {
        const t = ev.assistantMessageEvent?.type;
        if (r.ttftMs === null && t && t !== "start") r.ttftMs = at;
        if (t === "text_delta") { if (r.firstTextMs === null) r.firstTextMs = at; r.text += ev.assistantMessageEvent.delta ?? ""; }
        if (t === "error") r.errors.push(ev.assistantMessageEvent?.error?.errorMessage ?? "error");
      }
      if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message?.stopReason === "error") r.errors.push(ev.message?.errorMessage ?? "model error");
      if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message?.stopReason === "aborted") r.aborted = true;
      if (ev.type === "tool_execution_start") starts.set(ev.toolCallId, { name: ev.toolName, args: ev.args, at: ev._t, updates: [] });
      if (ev.type === "tool_execution_update") starts.get(ev.toolCallId)?.updates.push(Math.round(ev._t - starts.get(ev.toolCallId).at));
      if (ev.type === "tool_execution_end") {
        const s = starts.get(ev.toolCallId) ?? { name: ev.toolName, at: began, updates: [] };
        const text = (ev.result?.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
        r.tools.push({ name: s.name, args: s.args, ms: Math.round(ev._t - s.at), isError: !!ev.isError, updates: s.updates.length, updateTimes: s.updates.slice(0, 40), text: text.slice(0, 30000), textLen: text.length, details: ev.result?.details });
      }
      if (ev.type === "agent_end") { endedAt = ev._t; clearTimeout(settle); settle = setTimeout(() => finish("agent_end"), 1500); }
      if (ev.type === "agent_settled") { endedAt = endedAt ?? ev._t; finish("agent_settled"); }
      if (ev.type === "agent_start" && endedAt !== null) { endedAt = null; clearTimeout(settle); }
      if (ev.type === "_closed") finish("socket closed");
      during?.(ev, { at, began });
    };
    listeners.add(l);
    ask({ type: "prompt", message }).then((resp) => { if (!resp.success) { r.errors.push(resp.error); finish("refused"); } }).catch((e) => { r.errors.push(String(e.message)); finish("no answer"); });
  });
  /** A person's `!command`: its time to the answer, its streamed updates, its output. */
  const shell = async (command, { timeoutMs = 120_000, abortAfterMs } = {}) => {
    const began = now();
    const updates = [];
    const l = (ev) => { if (ev.type === "bash_execution_update") updates.push(Math.round(ev._t - began)); };
    listeners.add(l);
    let abortAckMs;
    if (abortAfterMs !== undefined) setTimeout(() => { const a = now(); ask({ type: "abort_bash" }).then(() => { abortAckMs = Math.round(now() - a); }).catch(() => {}); }, abortAfterMs);
    try {
      const resp = await ask({ type: "bash", command }, timeoutMs);
      const out = resp.data?.output ?? "";
      return { ms: Math.round(now() - began), ok: resp.success, error: resp.error, exitCode: resp.data?.exitCode, cancelled: resp.data?.cancelled, truncated: resp.data?.truncated, fullOutputPath: resp.data?.fullOutputPath, output: out.slice(0, 4000), outputLen: out.length, updates: updates.length, updateTimes: updates.slice(0, 30), abortAckMs };
    } finally { listeners.delete(l); }
  };
  const abort = async () => { const t = now(); await ask({ type: "abort" }); return { ackMs: Math.round(now() - t) }; };
  const conversation = async () => { const st = await ask({ type: "get_state" }); return { id: st.data?.sessionId, messages: st.data?.messageCount, file: st.data?.sessionFile, model: st.data?.model?.id }; };
  const newConversation = async () => { const t = now(); const r = await ask({ type: "new_session" }); return { ok: r.success, ms: Math.round(now() - t) }; };
  const close = () => { try { ws.close(); } catch {} };
  return { ask, send, prompt, shell, abort, conversation, newConversation, close, events, listeners, get closed() { return closed; } };
}
