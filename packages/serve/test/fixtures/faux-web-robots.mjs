// web_fetch's and web_save's network for the robots.txt tests (fetch-robots.test.mjs): hosts whose robots.txt says
// different things, every dial kept in `dials` with the User-Agent it sent. No socket: names resolve from a table and
// each answer is made here.
import { PNG } from "./faux-web-files.mjs";

/** Every request fetchImpl was asked for: [href, User-Agent]. A test empties it first. */
export const dials = [];

/** robots.example's robots.txt: every crawler kept out, AgentRun let in but for /private/. */
export const ROBOTS_TXT = "# A site's rules\nUser-agent: *\nDisallow: /\n\nUser-agent: AgentRun\nAllow: /\nDisallow: /private/\n";

const HOSTS = { "robots.example": "93.184.216.41", "down.example": "93.184.216.42", "hop.example": "93.184.216.43" };
const PAGE = "<html><head><title>A page</title></head><body><p>Field notes.</p></body></html>";

export default function web() {
  return {
    lookup: async (host) => {
      if (Object.hasOwn(HOSTS, host)) return [HOSTS[host]];
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    },
    fetchImpl: async (url, init) => {
      dials.push([url.href, init.headers["user-agent"]]);
      if (url.pathname === "/robots.txt") {
        if (url.hostname === "robots.example") return new Response(ROBOTS_TXT, { status: 200, headers: { "content-type": "text/plain" } });
        return new Response("Busy.", { status: 503, headers: { "content-type": "text/plain" } });
      }
      // A redirect from another host into robots.example's /private/.
      if (url.href === "https://hop.example/go") return new Response(null, { status: 302, headers: { location: "https://robots.example/private/cat.png" } });
      if (url.pathname.endsWith(".png")) return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
      return new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    },
  };
}
