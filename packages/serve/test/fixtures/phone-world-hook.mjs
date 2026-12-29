// Preloaded (NODE_OPTIONS=--import) into a real server or runner process of phone-calls-pg.test.mjs: its connections to the
// phone provider's API go to the test's stand-in, on the port PHONE_WORLD_PORT (one port a process, so the stand-in knows
// who called), and every other TLS connection is refused, so nothing leaves this machine. A build with no phoned.jar reads a
// stand-in's bytes. The process's own code runs as it is.
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";
import { jarBytes } from "./phone-world-jar.mjs";

const HOST = "api.phone-harness.com";
const port = Number(process.env.PHONE_WORLD_PORT);
tls.connect = (...args) => {
  const ours = args[0]?.host === HOST || args[0]?.servername === HOST;
  const socket = net.connect({ host: "127.0.0.1", port: ours ? port : 1 });
  socket.once("connect", () => socket.emit("secureConnect"));
  return socket;
};
const readFile = fsp.readFile;
fsp.readFile = (path, ...rest) => (String(path).endsWith("/phoned.jar") ? Promise.resolve(jarBytes(String(path))) : readFile(path, ...rest));
syncBuiltinESMExports();
