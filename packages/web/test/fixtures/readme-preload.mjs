// Loaded with --import before a README sample runs (readme-samples.test.mjs): `@parcha/agentrun-web` is this package's
// build, any other `@parcha/` package resolves as it does from this package, and no socket or name lookup leaves the
// machine.
import dns from "node:dns";
import { register, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

register("./readme-resolve.mjs", import.meta.url);

const denied = () => Object.assign(new Error("no network in a README example's test"), { code: "ECONNREFUSED" });
net.Socket.prototype.connect = function connect() {
  process.nextTick(() => this.destroy(denied()));
  return this;
};
for (const [module, name] of [[net, "connect"], [net, "createConnection"], [tls, "connect"]]) {
  module[name] = () => {
    const socket = new net.Socket();
    process.nextTick(() => socket.destroy(denied()));
    return socket;
  };
}
dns.lookup = (_host, options, callback) => process.nextTick(() => (callback ?? options)(Object.assign(denied(), { code: "ENOTFOUND" })));
dns.promises.lookup = async () => {
  throw Object.assign(denied(), { code: "ENOTFOUND" });
};
syncBuiltinESMExports();
