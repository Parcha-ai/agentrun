// A fake Chrome with several tabs, over one WebSocket server: what the raw-CDP driver (src/driver/cdp.ts) and the send watch
// (src/core/sends.ts) send it is answered from a model of each tab. A tab shows its address, a City field, a Send button and
// one "Clicked on <address>" line per click of it. A node's backend id is the same in every tab, so a click sent to the wrong
// tab lands there without an error. Send posts: every connection that holds that tab's requests (Fetch) is asked, and the
// post is in `state.sent` only when all of them let it go. `state.tabs` is in the browser's order; a new tab is listed first,
// as a browser may list it. It also answers the live view's stream: target discovery, its events and which tab is screencast.
import { createHash } from "node:crypto";
import http from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const encode = (text) => {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, payload]);
};
function decoder(onText, onClose) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 15;
      let length = buffer[1] & 127;
      let at = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); at = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); at = 10; }
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4);
      const body = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
      buffer = buffer.subarray(at + 4 + length);
      if (opcode === 1) onText(body.toString("utf8"));
      else if (opcode === 8) { onClose(); return; }
    }
  };
}

const NODES = { 10: { role: "textbox", name: "City", tag: "INPUT", box: { x: 100, y: 100 } }, 11: { role: "button", name: "Send", tag: "BUTTON", box: { x: 100, y: 200 } } };

export async function fakeTabs() {
  let made = 0;
  let sessions = 0;
  let requests = 0;
  const newTab = (url, openerId) => ({ targetId: `T${++made}`, url, doc: 1, clicks: [], ...(openerId ? { openerId } : {}) });
  const state = { tabs: [], sent: [], failed: [] };
  state.tabs.push(newTab("about:blank"));
  const calls = [];
  /** The commands held back (stall). */
  const stalls = [];
  const connections = new Set();
  /** The posts waiting for every holder's answer, by request id. */
  const posts = new Map();

  const info = (tab) => ({ targetId: tab.targetId, type: "page", url: tab.url, title: `Page ${tab.url}`, ...(tab.openerId ? { openerId: tab.openerId } : {}) });
  const tabOf = (targetId) => state.tabs.find((t) => t.targetId === targetId);
  const attach = (connection, targetId) => { const sessionId = `S${++sessions}`; connection.sessions.set(sessionId, { targetId, fetch: false }); return sessionId; };
  const tell = (method, params) => { for (const connection of connections) if (connection.discover) connection.write({ method, params }); };
  const announce = (tab) => {
    tell("Target.targetCreated", { targetInfo: info(tab) });
    for (const connection of connections) {
      if (!connection.auto) continue;
      const sessionId = attach(connection, tab.targetId);
      connection.write({ method: "Target.attachedToTarget", params: { sessionId, targetInfo: info(tab), waitingForDebugger: false } });
    }
  };
  /** A new tab of the browser, or one a page opened (`openerId`). */
  const open = (url, openerId) => { const tab = newTab(url, openerId); state.tabs.unshift(tab); announce(tab); return tab; };
  const close = (targetId) => {
    state.tabs = state.tabs.filter((t) => t.targetId !== targetId);
    tell("Target.targetDestroyed", { targetId });
    for (const connection of connections) {
      for (const [sessionId, s] of connection.sessions) {
        if (s.targetId !== targetId) continue;
        connection.sessions.delete(sessionId);
        if (connection.auto) connection.write({ method: "Target.detachedFromTarget", params: { sessionId, targetId } });
      }
    }
  };
  const post = (tab) => {
    const requestId = `R${++requests}`;
    const holders = [...connections].flatMap((connection) => [...connection.sessions].filter(([, s]) => s.targetId === tab.targetId && s.fetch).map(([sessionId]) => ({ connection, sessionId })));
    const url = `${new URL("/send", tab.url)}`;
    if (!holders.length) { state.sent.push({ tab: tab.targetId, page: tab.url }); return; }
    posts.set(requestId, { waiting: holders.length, page: tab.url, tab: tab.targetId });
    for (const { connection, sessionId } of holders) connection.write({ method: "Fetch.requestPaused", sessionId, params: { requestId, resourceType: "XHR", request: { method: "POST", url } } });
  };
  const answered = (requestId, go) => {
    const waiting = posts.get(requestId);
    if (!waiting) return;
    if (!go) { posts.delete(requestId); state.failed.push({ tab: waiting.tab, page: waiting.page }); return; }
    if (--waiting.waiting === 0) { posts.delete(requestId); state.sent.push({ tab: waiting.tab, page: waiting.page }); }
  };

  const axTree = (tab) => {
    const clicked = tab.clicks.map((_, i) => `c${i}`);
    return [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: `Page ${tab.url}` }, childIds: ["2", "n10", "n11", ...clicked] },
      { nodeId: "2", role: { value: "heading" }, name: { value: tab.url } },
      ...Object.entries(NODES).map(([id, node]) => ({ nodeId: `n${id}`, role: { value: node.role }, name: { value: node.name }, backendDOMNodeId: Number(id), properties: [{ name: "focusable", value: { value: true } }] })),
      ...tab.clicks.map((line, i) => ({ nodeId: `c${i}`, role: { value: "StaticText" }, name: { value: line } })),
    ];
  };
  const words = (tab) => [tab.url, "city", "send", ...tab.clicks].join(" ");

  function handle(connection, raw) {
    const { id, method, params = {}, sessionId } = JSON.parse(raw);
    const session = sessionId ? connection.sessions.get(sessionId) : undefined;
    const tab = session ? tabOf(session.targetId) : undefined;
    const stall = stalls.find((s) => !s.held && s.match(method, params, tab));
    if (stall?.error) {
      stalls.splice(stalls.indexOf(stall), 1);
      return connection.write({ id, ...(sessionId ? { sessionId } : {}), error: { code: -32000, message: stall.error } });
    }
    if (stall) { stall.held = () => handle(connection, raw); stall.reached(); return undefined; }
    calls.push({ method, params, ...(tab ? { tab: tab.targetId } : {}) });
    const reply = (result = {}) => connection.write({ id, ...(sessionId ? { sessionId } : {}), result });
    const error = (message) => connection.write({ id, ...(sessionId ? { sessionId } : {}), error: { code: -32000, message } });
    if (sessionId && !tab) return error("Session with given id not found.");
    const node = NODES[Number(String(params.objectId ?? "").replace("obj-", ""))];
    switch (method) {
      case "Target.setAutoAttach":
        if (sessionId) return reply();
        connection.auto = true;
        for (const t of state.tabs) connection.write({ method: "Target.attachedToTarget", params: { sessionId: attach(connection, t.targetId), targetInfo: info(t), waitingForDebugger: false } });
        return reply();
      case "Target.setDiscoverTargets":
        connection.discover = true;
        reply();
        for (const t of state.tabs) connection.write({ method: "Target.targetCreated", params: { targetInfo: info(t) } });
        return undefined;
      case "Page.startScreencast": connection.screen = sessionId; return reply();
      case "Page.stopScreencast": if (connection.screen === sessionId) connection.screen = undefined; return reply();
      case "Target.getTargets": return reply({ targetInfos: state.tabs.map(info) });
      case "Target.attachToTarget": {
        if (!tabOf(params.targetId)) return error("No target with given id found");
        const made = attach(connection, params.targetId);
        reply({ sessionId: made });
        if (connection.discover) connection.write({ method: "Target.attachedToTarget", params: { sessionId: made, targetInfo: info(tabOf(params.targetId)), waitingForDebugger: false } });
        return undefined;
      }
      case "Target.detachFromTarget": connection.sessions.delete(params.sessionId); return reply();
      case "Target.getTargetInfo": return tabOf(params.targetId) ? reply({ targetInfo: info(tabOf(params.targetId)) }) : error("No target with given id found");
      case "Target.createTarget": return reply({ targetId: open(params.url).targetId });
      // Every window has the size the browser was opened with.
      case "Browser.getWindowForTarget": return reply({ windowId: 1, bounds: { left: 0, top: 0, width: 1000, height: 700, windowState: "normal" } });
      case "Target.closeTarget":
        if (!tabOf(params.targetId)) return error("No target with given id found");
        close(params.targetId);
        return reply({ success: true });
      case "Fetch.enable": session.fetch = true; return reply();
      case "Fetch.continueRequest": answered(params.requestId, true); return reply();
      case "Fetch.failRequest": answered(params.requestId, false); return reply();
      case "Page.getFrameTree": return reply({ frameTree: { frame: { id: tab.targetId, url: tab.url } } });
      case "Accessibility.getFullAXTree": return reply({ nodes: axTree(tab) });
      case "Page.navigate": tab.url = params.url; tab.doc += 1; tab.clicks = []; tell("Target.targetInfoChanged", { targetInfo: info(tab) }); return reply({ frameId: tab.targetId, loaderId: `L${tab.doc}` });
      case "Page.getNavigationHistory": return reply({ currentIndex: 0, entries: [{ id: 1, url: tab.url }] });
      case "Page.captureScreenshot": return reply({ data: Buffer.from(tab.url).toString("base64") });
      case "DOM.resolveNode": return NODES[params.backendNodeId] ? reply({ object: { objectId: `obj-${params.backendNodeId}` } }) : error("No node with given id found");
      case "Input.dispatchMouseEvent":
        if (params.type === "mouseReleased" && params.y === NODES[11].box.y) { tab.clicks.push(`Clicked on ${tab.url}`); post(tab); }
        return reply();
      case "Runtime.evaluate": {
        const expression = params.expression ?? "";
        if (expression.includes("__buObs")) return reply({ result: { value: { idle: 1000, ready: "complete", url: tab.url, title: `Page ${tab.url}`, n: tab.clicks.length, doc: tab.doc } } });
        if (expression.includes("createTreeWalker")) return reply({ result: { value: words(tab).toLowerCase() } });
        if (expression.includes('document.readyState !== "loading"')) return reply({ result: { value: true } });
        if (expression.includes("outerHTML")) return reply({ result: { value: { url: tab.url, title: `Page ${tab.url}`, text: words(tab), html: `<html><body><p>${words(tab)}</p></body></html>`, contentType: "text/html" } } });
        if (expression.includes("location.href")) return reply({ result: { value: { url: tab.url, title: `Page ${tab.url}` } } });
        return reply({ result: { value: null } });
      }
      case "Runtime.callFunctionOn": {
        const fn = params.functionDeclaration ?? "";
        if (node && fn.includes("elementFromPoint")) return reply({ result: { value: { x: node.box.x, y: node.box.y, covered: false } } });
        if (node && fn.includes("return {tag:e.tagName")) return reply({ result: { value: { tag: node.tag, type: "" } } });
        return reply({ result: { value: null } });
      }
      default: return reply();
    }
  }

  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  server.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}${GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection = { sessions: new Map(), auto: false, write: (message) => { if (!socket.destroyed && socket.writable) socket.write(encode(JSON.stringify(message))); }, socket };
    connections.add(connection);
    socket.on("data", decoder((text) => handle(connection, text), () => socket.end(Buffer.from([0x88, 0x00]))));
    socket.on("close", () => connections.delete(connection));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  /** A page that moves by itself: no caller's command. */
  const move = (targetId, url) => { const tab = tabOf(targetId); tab.url = url; tab.doc += 1; tell("Target.targetInfoChanged", { targetInfo: info(tab) }); };
  /** Holds back the next command `match` answers for: `reached` resolves once it came, `release()` answers it. */
  const stall = (match) => {
    const made = { match };
    const reached = new Promise((resolve) => { made.reached = resolve; });
    stalls.push(made);
    return { reached, release: () => { stalls.splice(stalls.indexOf(made), 1); made.held?.(); } };
  };
  /** Answers the next command `match` answers for with an error. */
  const fail = (match) => void stalls.push({ match, error: "The command failed in the browser." });
  return {
    state, calls, open, close, move, stall, fail,
    /** The address of the tab being screencast to a viewer, if one is. */
    screen: () => { for (const connection of connections) { const s = connection.sessions.get(connection.screen); if (s) return tabOf(s.targetId)?.url; } return undefined; },
    /** The addresses of the open tabs, sorted. */
    addresses: () => state.tabs.map((t) => t.url).sort(),
    tabAt: (url) => state.tabs.find((t) => t.url === url),
    url: `ws://127.0.0.1:${server.address().port}/devtools/browser/fake`,
    async close_server() { for (const { socket } of connections) socket.destroy(); await new Promise((resolve) => server.close(resolve)); },
  };
}
