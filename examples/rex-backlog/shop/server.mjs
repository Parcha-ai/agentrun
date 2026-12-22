import { createServer } from "node:http";
import { shop } from "./src/app.mjs";
import { sample } from "./src/sample.mjs";

const port = Number(process.env.PORT ?? 3000), answer = shop(sample());

createServer((req, res) => {
  const { status, headers, body } = answer({ method: req.method, url: req.url, client: req.socket.remoteAddress });
  res.writeHead(status, headers);
  res.end(body);
}).listen(port, () => console.log(`Mug Shop is open at http://localhost:${port}`));
