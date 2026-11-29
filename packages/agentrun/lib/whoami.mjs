// `agentrun whoami`: the server every command here talks to, and where the key it sends comes from, once that server has
// taken the key. The check is GET /agents?limit=1, the read `agentrun login` checks a token with: capabilities answers
// anyone, with no key or a revoked one, so a 200 there proves nothing about the key. The key is named by its source
// alone (AGENTRUN_API_KEY, the config `agentrun login` wrote, AGENTRUN_TOKEN, or this machine's server token) and the
// file that holds it, never by any part of it. The address and the key are chosen as every command chooses them
// (cli.mjs targetOf), so this machine's server token goes only to this machine's server. A refused key, a server not
// reached and no key end as every command's do: 4, 3 and 4.
export const WHOAMI = {
  command: ["whoami"],
  pathParams: [],
  summary: "Say which server the CLI talks to and where its key comes from, once that server takes the key",
  route: "GET /agents?limit=1, to check the key",
  help: [],
  options: {},
  async run({ values, env, io, cli }) {
    const target = cli.targetOf(values, env);
    const client = cli.clientOf(target, io);
    const checked = await cli.request(client, { method: "GET", path: "/agents?limit=1", headers: {} });
    if (checked.code !== undefined) return checked.code;
    // Only the agents list counts: a 200 from another route or another kind of server checked no key.
    let list;
    try {
      list = JSON.parse(checked.bytes.toString("utf8"));
    } catch {
      list = undefined;
    }
    if (!Array.isArray(list?.agents) || !("next_cursor" in list)) {
      io.stderr.write(`The server at ${target.base} answered the key check with ${checked.response.status}, not an agents list; it is not an AgentRun API, or not at that address.\n`);
      return 1;
    }
    client.print({ base_url: target.base, key: target.source.key, key_file: target.source.file, accepted: true });
    return 0;
  },
};
