// `agentrun slack bridge`: the Slack bridge (agentrun-slack, from @parcha/agentrun-slack) run against the AgentRun this
// command talks to. Two words, since `agentrun slack ...` are the server's Slack notification settings' commands. The bridge reads its settings from the environment (its README names each); this command fills the two it
// can: AGENTRUN_URL, the server's address as every other command finds it (--base-url, AGENTRUN_BASE_URL, the config
// file, else the server started on this machine), and AGENTRUN_API_KEY, that server's token, which goes only with the
// address it came with. Either one set already is left as it is, and a set AGENTRUN_URL takes no token from here. The
// bridge is a program of its own, found on PATH as any agentrun-NAME is (cli.mjs externalOf), so this package carries
// none of the Chat SDK it runs on.

export const SLACK = {
  command: ["slack", "bridge"],
  pathParams: [],
  summary: "Put an agent in Slack: run the Slack bridge (agentrun-slack) against this AgentRun; a mention starts a run, it streams into the thread, replies steer it",
  help: [
    ["--base-url URL", "the AgentRun the bridge talks to (default: as every command finds it); AGENTRUN_URL, when set, wins"],
    ["--data DIR", "the data directory of the AgentRun on this machine (default ~/.agentrun)"],
    ["(environment)", "the Slack app's tokens and the trigger: SLACK_BOT_TOKEN, SLACK_APP_TOKEN (or SLACK_SIGNING_SECRET), AGENTRUN_SLACK_TRIGGER and AGENTRUN_SLACK_TRIGGER_SECRET; agentrun-slack --help names them all"],
  ],
  options: {},
  async run({ values, env, io, cli }) {
    // Loaded here: cli.mjs loads local.mjs, which loads this module.
    const { external, externalOf } = await import("./cli.mjs");
    const file = externalOf("slack", env);
    if (file === undefined) {
      throw cli.fail(2, "agentrun slack bridge runs the Slack bridge, the agentrun-slack command, and none is on PATH. Install it (npm install -g @parcha/agentrun-slack) or run it with npx @parcha/agentrun-slack; its README says how to make the Slack app.");
    }
    const childEnv = { ...env };
    if (!env.AGENTRUN_URL) {
      const target = cli.targetOf(values, env);
      childEnv.AGENTRUN_URL = target.base.replace(/\/v2$/, "");
      if (!env.AGENTRUN_API_KEY) childEnv.AGENTRUN_API_KEY = target.token;
    }
    return external(file, [], childEnv, io);
  },
};
