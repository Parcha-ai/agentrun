// The board over HTTP, on this machine only: JSON for the views, and MCP for the agents.
import { createServer } from "node:http";
import { answerMcp, backlogTools, timelineTools } from "./mcp.mjs";

const HOST = "127.0.0.1"; // key-gate: loopback-rule the board listens on this machine only
const MOST_BYTES = 100_000;

/**
 * Serves the board and returns its URL. `keys` says who a request comes from: { view, lead }, the views' key
 * and the main agent's. Every other agent has the key on its card.
 */
export async function serve({ board, timeline, agentrun, mediaDir, keys, port = 0 }) {
  // What the views can ask for. Whatever changes the board waits its turn.
  const actions = {
    "/message": ({ ticket, text }) => board.message(ticket, text, "You"),
    "/approve": ({ ticket }) => board.approve(ticket, "You"),
    "/post": ({ text, reply_to }) => board.post(text, reply_to),
    "/vote": ({ post, option }) => board.vote(post, option),
    "/like": ({ post }) => timeline.like("you", post),
    "/lead": () => board.lead.open(),
  };
  const mcp = {
    "/mcp/backlog": backlogTools(board),
    "/mcp/timeline": timelineTools({ timeline, board, agentrun, mediaDir }),
  };

  function whoAsks(request) {
    const key = request.headers.authorization?.replace("Bearer ", "");
    if (!key) return undefined;
    if (key === keys.view) return "view";
    if (key === keys.lead) return "lead";
    return board.cards.find((card) => card.key === key)?.id;
  }

  async function answer(request) {
    const { method, url } = request;
    const by = whoAsks(request);
    if (!by) return [401, { error: "no such key" }];

    if (by === "view") {
      if (method === "GET" && url === "/board") return [200, board.view()];
      if (method === "GET" && url.startsWith("/pull/")) return [200, board.pull(url.slice("/pull/".length))];
      if (method !== "POST" || !Object.hasOwn(actions, url)) return [404, { error: "not found" }];
      const body = await readJson(request);
      return [200, { said: await board.inTurn(() => actions[url](body)) }];
    }

    if (method !== "POST" || !Object.hasOwn(mcp, url)) return [404, { error: "not found" }];
    if (url === "/mcp/backlog" && by !== "lead") return [403, { error: "the main agent's alone" }];
    const message = await readJson(request);
    if (message.id === undefined) return [202];
    const reply = () => answerMcp(mcp[url], by, message);
    return [200, await (url === "/mcp/backlog" ? board.inTurn(reply) : reply())];
  }

  const server = createServer(async (request, response) => {
    let [status, body] = [];
    try {
      [status, body] = await answer(request);
    } catch (error) {
      [status, body] = [400, { error: error.message }];
    }
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body && JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, resolve);
  });
  return { url: `http://${HOST}:${server.address().port}`, close: () => server.close() };
}

async function readJson(request) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > MOST_BYTES) throw new Error("that is too long");
  }
  return JSON.parse(text);
}
