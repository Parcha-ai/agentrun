// The network of test/docker/listed-browser.docker.test.mjs, one container each: `site`, the listed host, over HTTPS with
// the certificate beside it; `elsewhere`, every other address, which answers nothing and logs whatever arrives.
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer as createHttps } from "node:https";
import { createServer } from "node:net";

const [role, certs] = process.argv.slice(2);
const log = (line) => process.stdout.write(`${line}\n`);
if (role === "site") {
	createHttps({ key: readFileSync(`${certs}/key.pem`), cert: readFileSync(`${certs}/cert.pem`) }, (req, res) => {
		log(`request ${req.url}`);
		if (req.url === "/away") return res.writeHead(302, { location: "https://evil.example/redirected" }).end();
		res.writeHead(200, { "content-type": "text/html" }).end("<title>listed</title><h1>The listed page</h1>");
	}).listen(443);
}
for (const port of role === "site" ? [80, 8443] : [53, 80, 443, 3478, 8443]) {
	createServer((socket) => {
		socket.on("error", () => undefined);
		log(`tcp ${port}`);
		socket.end();
	}).listen(port);
}
for (const port of role === "site" ? [] : [53, 443, 3478]) createSocket("udp4").on("message", (bytes) => log(`udp ${port} ${bytes.toString("latin1").replace(/[^a-z0-9.-]+/gi, ".")}`)).bind(port);
log("up");
