// The User-Agent serve sends when it fetches what a run asked for from a public host: web_fetch's direct fetch, web_save
// and a media tool's read of its input.
import { readFileSync } from "node:fs";
import { serveFile } from "./serve-file.js";

/** `AgentRun/<serve's version> (+<the public repository>)`. A site's operator reads who fetched and where to read about
 *  it; `AgentRun` is the token a robots.txt names it by. */
export const FETCH_USER_AGENT = `AgentRun/${(JSON.parse(readFileSync(serveFile("package.json"), "utf8")) as { version: string }).version} (+https://github.com/Parcha-ai/agentrun)`;
