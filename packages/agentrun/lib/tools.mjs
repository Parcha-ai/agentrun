// `agentrun tools catalog`: every tool an agent may be granted on AgentRun cloud (GET /v2/tools/catalog), each with the
// exact grant a definition's `tools` takes, the auth it needs, whether the caller connected it and the route that
// connects it. The catalog is AgentRun cloud's: a server of your own lists its tools in `agentrun server capabilities`
// and its MCP servers in `agentrun mcp-servers list`, and has no such route (404, exit 5 here).
import { MAX_PAGES } from "./follow.mjs";

const SOURCES = ["builtin", "fal", "monid", "composio", "contextforge", "custom"];
const MAX_LIMIT = 100;

/** The query the flags name, checked as the server checks it, so a typo is a usage error here rather than a 422. */
function queryOf(values, fail) {
  const query = new URLSearchParams();
  const named = values.source?.split(",").map((part) => part.trim()).filter(Boolean) ?? [];
  const unknown = named.filter((part) => !SOURCES.includes(part));
  if (unknown.length) throw fail(2, `--source takes ${SOURCES.join(", ")}, comma-separated; not ${unknown.join(", ")}.`);
  if (values.connected !== undefined && !["true", "false"].includes(values.connected)) throw fail(2, `--connected takes true or false, not ${values.connected}.`);
  // Only a Composio toolkit is connected or not: --connected alone reads that source, and refuses a --source without it.
  if (values.connected !== undefined && named.length && !named.includes("composio")) throw fail(2, "--connected filters Composio toolkits, so --source must include composio.");
  const sources = named.length ? named : values.connected !== undefined ? ["composio"] : [];
  if (sources.length) query.set("source", sources.join(","));
  for (const name of ["q", "category", "grant", "cursor"]) if (values[name] !== undefined) query.set(name, values[name]);
  if (values.limit !== undefined) {
    if (!/^\d+$/.test(values.limit) || Number(values.limit) < 1 || Number(values.limit) > MAX_LIMIT) throw fail(2, `--limit takes a whole number from 1 to ${MAX_LIMIT}, not ${values.limit}.`);
    query.set("limit", values.limit);
  }
  return query;
}

/** The answer's JSON when it is a catalog page (`tools` a list), else undefined. */
function pageOf(bytes) {
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    return value !== null && typeof value === "object" && Array.isArray(value.tools) ? value : undefined;
  } catch {
    return undefined;
  }
}

export const TOOLS_CATALOG = {
  command: ["tools", "catalog"],
  pathParams: [],
  // The operation help looks for in the server's document: a server that serves none lists no `tools catalog`.
  operationId: "listToolCatalog",
  summary: "List the tools an agent may be granted on AgentRun cloud: each one's grant, the auth it needs, whether you connected it and where to connect it",
  route: "GET /tools/catalog",
  help: [
    ["--source SOURCES", `only these sources, comma-separated: ${SOURCES.join(", ")} (all by default)`],
    ["--q WORDS", "only entries holding every word in their grant, name, description, provider or categories"],
    ["--category NAME", "only entries with this category (for example social, finance, media)"],
    ["--grant GRANT", "only the entries of exactly this grant (monid:<provider>/<endpoint> lists that endpoint's input_schema)"],
    ["--connected true|false", "only the Composio toolkits you have connected (true) or have not (false); reads every page, as --all does"],
    ["--limit N", `entries per page, 1 to ${MAX_LIMIT} (default 20)`],
    ["--cursor STRING", "the page after the one whose next_cursor this is"],
    ["--all", `every page: follows next_cursor and prints one list, its next_cursor null; stops past ${MAX_PAGES} pages, exit 1`],
    ["", "An entry's `grant` goes in an agent's tools as it is. A Composio toolkit with `connected` false carries `connect`, the route that links an account: agentrun api POST <its path without /v2>, or connect it in the console's Connections."],
  ],
  options: {
    source: { type: "string" },
    q: { type: "string" },
    category: { type: "string" },
    grant: { type: "string" },
    connected: { type: "string" },
    limit: { type: "string" },
    cursor: { type: "string" },
    all: { type: "boolean" },
  },
  async run({ values, env, io, cli }) {
    const query = queryOf(values, cli.fail);
    const target = cli.targetOf(values, env);
    const client = cli.clientOf(target, io);
    const refused = client.refused;
    // A server with no catalog route is one of your own, not a refusal of this key: say where its tools are listed.
    client.refused = (response, bytes) => {
      if (response.status !== 404) return refused(response, bytes);
      io.stderr.write(`The server at ${target.base} has no tool catalog (404): agentrun tools catalog lists AgentRun cloud's. A server of your own lists its tools in agentrun server capabilities and its MCP servers in agentrun mcp-servers list.\n`);
      return 5;
    };
    const every = values.all === true || values.connected !== undefined;
    if (!every) {
      const got = await cli.request(client, { method: "GET", path: `/tools/catalog${query.size ? `?${query}` : ""}`, headers: {} });
      if (got.code !== undefined) return got.code;
      const page = pageOf(got.bytes);
      if (!page) return io.stderr.write(`The server at ${target.base} answered GET /v2/tools/catalog with ${got.response.status}, not a catalog page.\n`), 1;
      client.print(page);
      return 0;
    }
    const tools = [];
    const cursors = new Set(query.has("cursor") ? [query.get("cursor")] : []);
    let last;
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) return io.stderr.write(`agentrun tools catalog: the server still had a next page after ${MAX_PAGES}; stopped there and printed nothing.\n`), 1;
      const got = await cli.request(client, { method: "GET", path: `/tools/catalog?${query}`, headers: {} });
      if (got.code !== undefined) return got.code;
      last = pageOf(got.bytes);
      if (!last) return io.stderr.write(`agentrun tools catalog: page ${page} is not a catalog page; printed nothing.\n`), 1;
      tools.push(...last.tools);
      const next = last.next_cursor;
      if (next === null || next === undefined) break;
      if (typeof next !== "string" || next === "" || cursors.has(next)) return io.stderr.write("agentrun tools catalog: the server answered the same next_cursor twice, or one that is not a cursor; stopped and printed nothing.\n"), 1;
      cursors.add(next);
      query.set("cursor", next);
    }
    const wanted = values.connected === undefined ? undefined : values.connected === "true";
    // The last page's sources: a source still loading on the first page may be read whole by the last.
    client.print({ ...last, tools: wanted === undefined ? tools : tools.filter((tool) => tool?.connected === wanted), next_cursor: null });
    return 0;
  },
};
