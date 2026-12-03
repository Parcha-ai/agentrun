// The undici under this process's fetch and WebSocket: undici 8's, not the one Node bundles. The bundled one in Node
// 22.23 and 24 (undici 6.28+ and 7) throws from a socket's end event when an answer's body is paused unread as its
// server closes the connection (nodejs/undici#5360). A slow client holding the model proxy back, or a download between
// two writes, is such an answer. No caller can catch that throw, and it ends the process with every run in it. undici 8
// completes the paused answer instead.
//
// Node's fetch, Request, Response and WebSocket stay Node's; only the connections they open move, through the global
// dispatcher. HTTP/1 only, as Node's own default is. env-proxy.ts installs undici 8's proxy agent in this one's place
// when a proxy is named. Imported first by each process that calls out: the CLI (the server, the runner, an eval) and a
// run's own process.
import { Agent, setGlobalDispatcher } from "undici";

setGlobalDispatcher(new Agent({ allowH2: false }));
