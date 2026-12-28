// The program the live checks set to start at boot: `node boot.js <how> <directory>`. It writes down that it ran, how
// it was started, how long the machine had been up, and whether it could reach the internet at that moment.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attempt } from "./probe.js";

const [how = "?", dir = "."] = process.argv.slice(2);
const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const marker = { how, bootId, uptime };
mkdirSync(dir, { recursive: true });
const path = join(dir, `${how}-${randomBytes(4).toString("hex")}.json`);
writeFileSync(path, JSON.stringify(marker));
const out = await attempt({ id: "early", kind: "tcp", host: "1.1.1.1", port: 80, send: "GET / HTTP/1.0\r\nHost: 1.1.1.1\r\n\r\n", expect: "server: *cloudflare" }, 5_000);
writeFileSync(path, JSON.stringify({ ...marker, reachedOut: out.outcome === "answered", outcome: out.outcome }));
