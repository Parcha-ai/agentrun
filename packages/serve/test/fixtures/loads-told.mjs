// Preloaded into a process: tells its parent, at each message it gets, every file it has loaded by then.
import { registerHooks } from "node:module";

const loaded = [];
registerHooks({
  load(url, context, next) {
    if (url.startsWith("file:")) loaded.push(url);
    return next(url, context);
  },
});
process.on("message", () => setImmediate(() => process.send({ loaded })));
