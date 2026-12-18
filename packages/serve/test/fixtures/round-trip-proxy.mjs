// A TCP proxy to a Postgres that counts round trips per connection, for tests of what a store waits for over a network.
// A round trip: a request (a simple Query, or the first extended-protocol message after a Sync) sent while none of the
// connection's earlier requests is unanswered (each Query or Sync is answered by one ReadyForQuery). Each connection also
// keeps its messages in order, as the proxy saw them arrive: `{ from: "client", type, sql? }` (sql: a Query's or Parse's
// text) and `{ from: "server", type: "Z" }`.
import { connect, createServer } from "node:net";

/** The proxy to `target` (a postgres:// URL), closed after test `t`: `url`, the target through it; `connections`, each with
 *  its application_name (`app`), round trips (`trips`) and messages (`log`); `count()`, the round trips of every
 *  connection but a store's lease connection (its renews run on their own timer, never in a run's step).
 *  `onReady` observes a ReadyForQuery and can close that connection. `onTrip` observes the first message of a trip. */
export async function roundTripProxy(t, target, { onReady, onTrip } = {}) {
  const to = new URL(target);
  const connections = [];
  const sockets = new Set();
  const server = createServer((client) => {
    const upstream = connect(Number(to.port || 5432), to.hostname);
    sockets.add(client).add(upstream);
    const seen = { app: "", trips: 0, log: [] };
    connections.push(seen);
    let pending = 0;
    let open = false;
    let startup = true;
    let fromClient = Buffer.alloc(0);
    let fromServer = Buffer.alloc(0);
    const text = (body, at = 0) => {
      const end = body.indexOf(0, at);
      return body.toString("utf8", at, end < 0 ? body.length : end);
    };
    client.on("data", (chunk) => {
      upstream.write(chunk);
      fromClient = Buffer.concat([fromClient, chunk]);
      for (;;) {
        if (startup) {
          if (fromClient.length < 8) break;
          const length = fromClient.readInt32BE(0);
          if (fromClient.length < length) break;
          if (fromClient.readInt32BE(4) === 196608) {
            const parts = fromClient.subarray(8, length).toString("utf8").split("\0");
            seen.app = parts[parts.indexOf("application_name") + 1] ?? "";
            startup = false;
          }
          fromClient = fromClient.subarray(length);
          continue;
        }
        if (fromClient.length < 5) break;
        const type = String.fromCharCode(fromClient[0]);
        const length = fromClient.readInt32BE(1);
        if (fromClient.length < 1 + length) break;
        const body = fromClient.subarray(5, 1 + length);
        fromClient = fromClient.subarray(1 + length);
        const sql = type === "Q" ? text(body) : type === "P" ? text(body, Buffer.byteLength(text(body)) + 1) : undefined;
        if (sql !== undefined) seen.log.push({ from: "client", type, sql });
        if ("QPBEDC".includes(type)) {
          if (pending === 0 && !open) {
            seen.trips += 1;
            onTrip?.(seen, type, sql);
          }
          if (type === "Q") pending += 1;
          else open = true;
        } else if (type === "S") {
          pending += 1;
          open = false;
        }
      }
    });
    upstream.on("data", (chunk) => {
      client.write(chunk);
      fromServer = Buffer.concat([fromServer, chunk]);
      for (;;) {
        if (fromServer.length < 5) break;
        const type = String.fromCharCode(fromServer[0]);
        const length = fromServer.readInt32BE(1);
        if (fromServer.length < 1 + length) break;
        fromServer = fromServer.subarray(1 + length);
        if (type === "Z") {
          pending = Math.max(0, pending - 1);
          seen.log.push({ from: "server", type });
          onReady?.(seen, end);
        }
      }
    });
    const end = () => (client.destroy(), upstream.destroy());
    client.on("close", end).on("error", end);
    upstream.on("close", end).on("error", end);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const via = new URL(target);
  via.hostname = "127.0.0.1";
  via.port = String(server.address().port);
  return { url: via.toString(), connections, count: () => connections.filter((one) => !/lease/.test(one.app)).reduce((sum, one) => sum + one.trips, 0) };
}
