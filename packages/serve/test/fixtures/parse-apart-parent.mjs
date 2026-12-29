// A server's stand-in that parses one large feed in a process of its own, until it is killed (parse-apart.test.mjs).
import { parseOffLoop } from "../../dist/feed/parse-pool.js";
import { largeFeed } from "../parse-apart-support.mjs";

process.send("parsing");
for (;;) await parseOffLoop(largeFeed(4)).catch(() => {});
