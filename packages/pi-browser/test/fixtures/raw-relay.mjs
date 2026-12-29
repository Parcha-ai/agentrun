// A CDP relay on loopback whose WebSocket frames the test writes itself, for what a client does with a frame rather than
// with a command: it records each upgrade's headers, offers permessage-deflate when asked to, and says when the client's
// socket ended. `frames` builds the server's frames, which are never masked.
import { createHash } from "node:crypto";
import http from "node:http";
import { deflateRawSync } from "node:zlib";

const frame = (first, body, length = body.length) => {
  const head = length < 126 ? Buffer.from([first, length]) : length < 65_536 ? Buffer.from([first, 126, length >> 8, length & 255]) : Buffer.concat([Buffer.from([first, 127]), Buffer.alloc(8)]);
  if (length >= 65_536) head.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([head, body]);
};
export const frames = {
  text: (text) => frame(0x81, Buffer.from(text)),
  /** One message in several frames: the first says text, the last says it ends. */
  fragmented: (parts) => Buffer.concat(parts.map((part, i) => frame((i === 0 ? 1 : 0) | (i === parts.length - 1 ? 0x80 : 0), Buffer.from(part)))),
  /** A message as permessage-deflate sends it: compressed, less the four bytes the client puts back. */
  deflated: (text) => frame(0xc1, deflateRawSync(Buffer.from(text), { finishFlush: 2 }).subarray(0, -4)),
  /** The header of a message of `length` bytes, and none of them. */
  announced: (length) => frame(0x81, Buffer.alloc(0), length),
};

export async function rawRelay(t, { deflate = false, onOpen } = {}) {
  const upgrades = [];
  const sockets = new Set();
  let ended = 0;
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket) => {
    upgrades.push({ path: req.url, headers: { ...req.headers } });
    sockets.add(socket);
    socket.on("close", () => { sockets.delete(socket); ended += 1; });
    socket.on("error", () => {});
    socket.on("data", (chunk) => { if ((chunk[0] & 15) === 8) socket.end(Buffer.from([0x88, 0])); });
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${deflate ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : ""}\r\n`);
    onOpen?.(socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
  return {
    url: `ws://127.0.0.1:${server.address().port}/cdp`,
    upgrades,
    send: (bytes) => { for (const socket of sockets) socket.write(bytes); },
    ended: () => ended,
  };
}
