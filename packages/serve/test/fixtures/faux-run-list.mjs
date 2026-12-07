// A faux model whose run's process asks its runner, over its own channel (fd 4), for its agent's runs: what code running
// in a run's process could ask. "List runs of <agent>." writes one store call of runs.list on the channel, reads its
// answer off the channel's socket beside the process's own reader, and answers with it: `{ "listed": [...] }` (each
// row's id, labels and summary) or `{ "refused": "<message>" }`. Anything else is answered with its own words, so a
// run's summary holds them.
import { deserialize, serialize } from "node:v8";

const TAG = "\u0000agentrun-rpc";
const CALL_ID = 2 ** 30;
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(""));
const frame = (message) => {
  const body = serialize(message);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
};

/** The answer to the call `id` on the channel's socket: every frame read beside the process's own reader. */
function answerOf(socket, id) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => (socket.off("data", onData), reject(new Error("no answer on the channel"))), 20_000);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0);
        const message = deserialize(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length);
        if (message?.id !== id || (message.t !== "ok" && message.t !== "err")) continue;
        clearTimeout(timer);
        socket.off("data", onData);
        resolve(message);
        return;
      }
    };
    socket.on("data", onData);
  });
}

export default async function reply(context, faux) {
  const last = textOf(context.messages.filter((m) => m.role === "user").at(-1));
  const asked = /List runs of (\S+)\./.exec(last);
  if (!asked) return faux.message(`Answered: ${last}`);
  const socket = process._getActiveHandles().find((handle) => handle?._handle?.fd === 4);
  if (!socket) return faux.message(JSON.stringify({ error: "no channel socket in this process" }));
  const answer = answerOf(socket, CALL_ID);
  socket.write(frame({ t: "call", id: CALL_ID, to: "store", m: "runs.list", a: [{ agentId: asked[1] }] }));
  const got = await answer;
  if (got.t === "err") return faux.message(JSON.stringify({ refused: got.e?.[TAG] === "error" ? got.e.message : String(got.e) }));
  return faux.message(JSON.stringify({ listed: (got.v ?? []).map((row) => ({ id: row.id, labels: row.labels, summary: row.summary })) }));
}
